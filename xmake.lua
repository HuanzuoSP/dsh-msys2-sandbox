task("msys2-runtime")
    set_menu {
        usage = "xmake msys2-runtime [options]",
        description = "Build the DSH private-object-namespace MSYS2 runtime package.",
        options = {
            {"c", "check", "k", nil, "Check the UCRT64/MSYS runtime build toolchain without building."},
            {"i", "install", "k", nil, "Deploy the built package into the isolated MSYS2 root (DSH_MSYS2_RUNTIME_ROOT)."}
        }
    }
    on_run("scripts/msys2_runtime")
task_end()
