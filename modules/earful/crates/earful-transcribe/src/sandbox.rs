//! The worker's confinement on Linux (isolate-speech-engine design 2 and 3; ADR 0024, 0027), the safe steps. The
//! binary runs them at the start of `main`, in this order, around its one `unsafe` call, which closes every
//! descriptor above stderr (`close_inherited_descriptors`, in `main.rs`, so nothing else can call it):
//!
//! 1. [`one_thread`]: only code before `main` can have started a second thread, and the close is sound only in one;
//! 2. the close, then [`open_above_stderr`] finds nothing;
//! 3. [`own_session`]: no controlling terminal, so no `/dev/tty`;
//! 4. [`tie_to_service`]: killed when the service dies, and gone if it already has;
//! 5. [`no_new_privileges`];
//! 6. [`no_core_dumps`]: no dump, and not dumpable, so no process of the same user reads its memory through `/proc`;
//! 7. [`clean_environment`]: nothing from the service's environment.
//!
//! Each returns why it failed, and the worker then refuses to run (design 4: these are required everywhere). Landlock
//! and the system call filter come later (task 3.2).

use std::fs::File;
use std::io;
use std::os::fd::AsRawFd;
use std::path::Path;

use rustix::process::{
    DumpableBehavior, Pid, Resource, Rlimit, Signal, getppid, set_dumpable_behavior,
    set_parent_process_death_signal, setrlimit, setsid,
};

/// The threads in a task folder, such as `/proc/self/task`. The listing's descriptor is closed when it returns.
pub fn threads_in(tasks: &Path) -> io::Result<usize> {
    let mut n = 0;
    for entry in std::fs::read_dir(tasks)? {
        entry?;
        n += 1;
    }
    Ok(n)
}

/// That this process runs one thread, from `/proc/self/task`; an error when it runs more or the folder cannot be
/// listed.
pub fn one_thread() -> Result<(), String> {
    match threads_in(Path::new("/proc/self/task")) {
        Ok(1) => Ok(()),
        Ok(n) => Err(format!(
            "it runs {n} threads before it confines itself, so code before main started one"
        )),
        Err(e) => Err(format!(
            "it cannot list its threads in /proc/self/task: {e}"
        )),
    }
}

/// The open descriptors above stderr, from a listing of `/proc/self/fd` that leaves out its own.
pub fn open_above_stderr() -> io::Result<Vec<i32>> {
    let listing = File::open("/proc/self/fd")?;
    let own = listing.as_raw_fd();
    let mut dir = rustix::fs::Dir::new(listing)?;
    let mut open = Vec::new();
    while let Some(entry) = dir.read() {
        let entry = entry?;
        let Some(fd) = entry
            .file_name()
            .to_str()
            .ok()
            .and_then(|name| name.parse::<i32>().ok())
        else {
            continue;
        };
        if fd > 2 && fd != own {
            open.push(fd);
        }
    }
    Ok(open)
}

/// That nothing above stderr is open.
pub fn nothing_above_stderr() -> Result<(), String> {
    match open_above_stderr() {
        Ok(open) if open.is_empty() => Ok(()),
        Ok(open) => Err(format!(
            "descriptors {open:?} are still open after closing every one above stderr"
        )),
        Err(e) => Err(format!(
            "it cannot list its descriptors in /proc/self/fd: {e}"
        )),
    }
}

/// A session and process group of its own, with no controlling terminal (design 2, step 2). Fails if the worker
/// leads a process group already, so the service must not start it in one of its own.
pub fn own_session() -> Result<(), String> {
    setsid()
        .map(drop)
        .map_err(|e| format!("it cannot start a session of its own: {e}"))
}

/// `SIGKILL` when the service's thread that started it exits, then a check that the service, `service`, is still its
/// parent: if it died before the signal was set, the worker would outlive it (design 2, step 3).
pub fn tie_to_service(service: u32) -> Result<(), String> {
    set_parent_process_death_signal(Some(Signal::KILL))
        .map_err(|e| format!("it cannot set its parent-death signal: {e}"))?;
    let parent = Pid::as_raw(getppid());
    if u32::try_from(parent).ok() != Some(service) {
        return Err(format!(
            "its parent, pid {parent}, is not the service, pid {service}"
        ));
    }
    Ok(())
}

/// No new privileges for it and any thread it starts (design 2, step 4).
pub fn no_new_privileges() -> Result<(), String> {
    rustix::thread::set_no_new_privs(true)
        .map_err(|e| format!("it cannot set no-new-privileges: {e}"))
}

/// No core dump, and not dumpable (design 2, step 5): a dump would hold the person's audio and text.
pub fn no_core_dumps() -> Result<(), String> {
    let none = Rlimit {
        current: Some(0),
        maximum: Some(0),
    };
    setrlimit(Resource::Core, none).map_err(|e| format!("it cannot turn off core dumps: {e}"))?;
    set_dumpable_behavior(DumpableBehavior::NotDumpable)
        .map_err(|e| format!("it cannot make itself not dumpable: {e}"))
}

/// That its environment is empty (design 3): no `TRANSCRIBE_*`, `LD_*`, `HOME` or D-Bus variable can reach the engine,
/// however the service was started. The worker cannot clear its environment itself without `unsafe` code, so it
/// refuses instead. The CPU builds get no variables at all; the Vulkan build's few (the loader's) come with it.
pub fn clean_environment() -> Result<(), String> {
    let names: Vec<String> = std::env::vars_os()
        .map(|(name, _)| name.to_string_lossy().into_owned())
        .collect();
    if names.is_empty() {
        return Ok(());
    }
    Err(format!(
        "its environment holds {}, and the service starts it with none",
        names.join(", ")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn a_second_thread_refuses() {
        let (stop, wait) = mpsc::channel::<()>();
        let thread = std::thread::spawn(move || wait.recv());
        let refused = one_thread().unwrap_err();
        assert!(refused.contains("threads"), "{refused}");
        stop.send(()).unwrap();
        thread.join().unwrap().unwrap();
    }

    #[test]
    fn a_task_folder_it_cannot_list_refuses() {
        assert!(threads_in(Path::new("/nonexistent/task")).is_err());
        assert!(threads_in(Path::new("/proc/self/task")).unwrap() >= 1);
    }

    #[test]
    fn an_open_descriptor_is_found() {
        let file = File::open("/proc/self/exe").unwrap();
        let open = open_above_stderr().unwrap();
        assert!(open.contains(&file.as_raw_fd()), "{open:?}");
        assert!(nothing_above_stderr().is_err());
    }
}
