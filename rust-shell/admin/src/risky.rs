// evani-admin-risky-command.exe: the same program as evani-admin.exe (main.rs), built under a name and a Windows
// description of its own. It runs only as the elevated half for ONE command on the deny list's "windows-prompt"
// list, so Windows' prompt for that command names it ("Evani.App: ONE risky admin command") and shows the command,
// never looking like the routine session prompt (M1). main.rs checks which of the two it is (CARGO_BIN_NAME).
include!("main.rs");
