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
//! (`landlock_rules`) and the system call filter (`seccomp`) come after them.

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
    one_thread_of(threads_in(Path::new("/proc/self/task")))
}

/// [`one_thread`]'s verdict on a count of threads, or on the error from counting them.
fn one_thread_of(count: io::Result<usize>) -> Result<(), String> {
    match count {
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
    let mut names = Vec::new();
    while let Some(entry) = dir.read() {
        names.push(entry?.file_name().to_string_lossy().into_owned());
    }
    Ok(above_stderr(&names, own))
}

/// The descriptors above stderr in a listing of a descriptor folder's names, but `own`, the listing's.
fn above_stderr(names: &[String], own: i32) -> Vec<i32> {
    names
        .iter()
        .filter_map(|name| name.parse::<i32>().ok())
        .filter(|&fd| fd > 2 && fd != own)
        .collect()
}

/// That nothing above stderr is open.
pub fn nothing_above_stderr() -> Result<(), String> {
    nothing_in(open_above_stderr())
}

/// [`nothing_above_stderr`]'s verdict on a listing, or on the error from listing.
fn nothing_in(open: io::Result<Vec<i32>>) -> Result<(), String> {
    match open {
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

/// That its environment holds only the variables its build takes (design 3): none for the CPU builds, the Vulkan
/// loader's few for the Vulkan build ([`crate::gpu::allowed_environment`]). The service clears the rest
/// (`env_clear()`); the worker cannot clear it itself without `unsafe` code, so it refuses to run if the service did
/// not. That keeps the variables read later, such as `TRANSCRIBE_*`, `HOME` and D-Bus's, from the engine. It is only
/// a tripwire for `LD_PRELOAD` and `LD_LIBRARY_PATH`: the dynamic loader acts on those before `main`, so only the
/// service's `env_clear()` protects against them.
pub fn clean_environment() -> Result<(), String> {
    let names: Vec<String> = std::env::vars_os()
        .map(|(name, _)| name.to_string_lossy().into_owned())
        .collect();
    unexpected(&names, crate::gpu::allowed_environment())
}

/// The refusal for the variables of `names` that `allowed` does not list.
fn unexpected(names: &[String], allowed: &[&str]) -> Result<(), String> {
    let extra: Vec<&str> = names
        .iter()
        .map(String::as_str)
        .filter(|n| !allowed.contains(n))
        .collect();
    if extra.is_empty() {
        return Ok(());
    }
    let takes = if allowed.is_empty() {
        "none".to_owned()
    } else {
        format!("only {}", allowed.join(", "))
    };
    Err(format!(
        "its environment holds {}, and this build takes {takes}",
        extra.join(", ")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_thread_passes_and_more_or_an_error_refuses() {
        assert_eq!(one_thread_of(Ok(1)), Ok(()));
        let refused = one_thread_of(Ok(2)).unwrap_err();
        assert!(refused.contains("2 threads"), "{refused}");
        let refused =
            one_thread_of(Err(io::Error::from(io::ErrorKind::PermissionDenied))).unwrap_err();
        assert!(refused.contains("cannot list"), "{refused}");
    }

    #[test]
    fn threads_are_counted_and_a_folder_it_cannot_list_is_an_error() {
        let dir = std::env::temp_dir().join(format!("earful-task-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for task in ["100", "101", "102"] {
            std::fs::create_dir_all(dir.join(task)).unwrap();
        }
        let counted = threads_in(&dir);
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(counted.unwrap(), 3);
        assert!(threads_in(Path::new("/nonexistent/task")).is_err());
    }

    #[test]
    fn the_listing_leaves_out_stdio_its_own_descriptor_and_the_dot_entries() {
        let names: Vec<String> = [".", "..", "0", "1", "2", "3", "7", "12"]
            .iter()
            .map(|n| n.to_string())
            .collect();
        assert_eq!(above_stderr(&names, 3), [7, 12]);
        assert_eq!(nothing_in(Ok(vec![])), Ok(()));
        let refused = nothing_in(Ok(vec![7, 12])).unwrap_err();
        assert!(refused.contains("[7, 12]"), "{refused}");
        assert!(nothing_in(Err(io::Error::from(io::ErrorKind::NotFound))).is_err());
    }

    #[test]
    fn only_the_variables_of_its_build_pass() {
        let names = |n: &[&str]| n.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(unexpected(&names(&[]), &[]), Ok(()));
        let refused = unexpected(&names(&["HOME"]), &[]).unwrap_err();
        assert!(
            refused.contains("HOME") && refused.contains("takes none"),
            "{refused}"
        );
        let vulkan = crate::gpu::VULKAN_ENVIRONMENT;
        assert_eq!(
            unexpected(&names(&["VK_ICD_FILENAMES", "XDG_DATA_DIRS"]), vulkan),
            Ok(())
        );
        let refused = unexpected(
            &names(&["VK_ICD_FILENAMES", "LD_PRELOAD", "TRANSCRIBE_X"]),
            vulkan,
        )
        .unwrap_err();
        assert!(
            refused.starts_with("its environment holds LD_PRELOAD, TRANSCRIBE_X,"),
            "{refused}"
        );
    }

    #[test]
    fn an_open_descriptor_is_found() {
        let file = File::open("/proc/self/exe").unwrap();
        let open = open_above_stderr().unwrap();
        assert!(open.contains(&file.as_raw_fd()), "{open:?}");
    }
}
