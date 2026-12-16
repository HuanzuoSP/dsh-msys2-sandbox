local function run_process(process, program, args, options)
    local child, errors = process.openv(program, args, options)
    if not child then
        raise(string.format("cannot start %s: %s", tostring(program), tostring(errors)))
    end
    local completed, exit_code = child:wait()
    child:close()
    if completed ~= 1 or exit_code ~= 0 then
        raise(string.format("command failed (exit %s): %s", tostring(exit_code), tostring(program)))
    end
end

local read_file

local function capture(process, program, args, allow_failure)
    local output_file = os.tmpfile()
    local error_file = os.tmpfile()
    local child, errors = process.openv(program, args, {stdout = output_file, stderr = error_file})
    if not child then
        os.rm(output_file)
        os.rm(error_file)
        raise(string.format("cannot start %s: %s", tostring(program), tostring(errors)))
    end
    local completed, exit_code = child:wait()
    child:close()
    local output = read_file(output_file)
    local stderr = read_file(error_file)
    os.rm(output_file)
    os.rm(error_file)
    if (completed ~= 1 or exit_code ~= 0) and not allow_failure then
        raise(string.format("command failed: %s\n%s", tostring(program), stderr))
    end
    return (output or ""):gsub("^%s+", ""):gsub("%s+$", ""), exit_code
end

read_file = function (filename)
    local file, errors = io.open(filename, "rb")
    if not file then
        raise(string.format("cannot read %s: %s", filename, tostring(errors)))
    end
    local content = file:read("*a")
    file:close()
    return content
end

local function write_file(filename, content)
    local file, errors = io.open(filename, "wb")
    if not file then
        raise(string.format("cannot write %s: %s", filename, tostring(errors)))
    end
    file:write(content)
    file:close()
end

local function to_msys_path(filename)
    local drive, remainder = filename:match("^([A-Za-z]):[/\\](.*)$")
    if drive then
        return "/" .. drive:lower() .. "/" .. remainder:gsub("\\", "/")
    end
    return filename:gsub("\\", "/")
end

local function check_toolchain(project_root)
    local process = import("core.base.process")
    local msys_root = os.getenv("MSYS2_ROOT_WIN")
    if not msys_root or msys_root == "" then
        raise("MSYS2_ROOT_WIN is unset; invoke this task through scripts/xmake-msys2-runtime.sh")
    end
    msys_root = msys_root:gsub("[/\\]+$", "")
    local sysbin = msys_root .. "\\usr\\bin\\"
    local ucrtbin = msys_root .. "\\ucrt64\\bin\\"
    local optbin = msys_root .. "\\opt\\bin\\"
    local tools = {
        {"xmake", ucrtbin .. "xmake"},
        {"pacman", sysbin .. "pacman.exe"},
        {"makepkg", sysbin .. "makepkg"},
        {"make", sysbin .. "make.exe"},
        {"git", sysbin .. "git.exe"},
        {"patch", sysbin .. "patch.exe"},
        {"gcc", sysbin .. "gcc.exe"},
        {"x86_64-w64-mingw32-gcc", optbin .. "x86_64-w64-mingw32-gcc.exe"}
    }
    for _, tool in ipairs(tools) do
        if not os.isfile(tool[2]) then
            raise("missing required tool " .. tool[1] .. ": " .. tool[2])
        end
        cprint(string.format("%-28s %s", tool[1] .. ":", tool[2]))
    end

    local msys_target = capture(process, tools[7][2], {"-dumpmachine"})
    local cross_target = capture(process, tools[8][2], {"-dumpmachine"})
    if msys_target ~= "x86_64-pc-cygwin" then
        raise("MSYS GCC target must be x86_64-pc-cygwin, got " .. msys_target)
    end
    if cross_target ~= "x86_64-w64-mingw32" then
        raise("MinGW cross GCC target must be x86_64-w64-mingw32, got " .. cross_target)
    end
    cprint("MSYS compiler target: " .. msys_target)
    cprint("MinGW compiler target: " .. cross_target)

    local packages = {
        "autotools", "cocom", "docbook-xsl", "gcc", "gettext-devel", "git",
        "libiconv-devel", "libzstd-devel", "mingw-w64-cross-crt",
        "mingw-w64-cross-gcc", "mingw-w64-cross-zlib", "perl", "xmlto",
        "zlib-devel"
    }
    local missing = {}
    for _, package in ipairs(packages) do
        local output, exit_code = capture(process, tools[2][2], {"-Q", package}, true)
        if exit_code == 0 then
            cprint(output:gsub("%s+$", ""))
        else
            table.insert(missing, package)
        end
    end
    if #missing > 0 then
        raise("missing MSYS2 packages: " .. table.concat(missing, ", "))
    end
    cprint("All official PKGBUILD dependencies are installed.")
end

local function build_runtime(project_root)
    local integration = path.join(project_root, "scripts", "msys2-runtime")
    local build_root_override = os.getenv("DSH_MSYS2_RUNTIME_BUILD_ROOT")
    local build_root = (build_root_override and build_root_override ~= "")
        and path.absolute(build_root_override)
        or path.join(integration, "build")
    local packages_repo = path.join(build_root, "MSYS2-packages")
    local recipe_root = path.join(build_root, "runtime-package")
    local package_dir = path.join(recipe_root, "msys2-runtime")
    local packages_revision = "fbf43fa2d0695b72f2157c80368aded4f7f8e28e"
    local runtime_commit = "50c44b7c03c8a3298dc838b8768973e2020b9ed6"
    local patch_name = "0048-DSH-use-private-object-namespace-for-MSYS2-runtime.patch"
    -- The maintained patch in scripts/msys2-runtime/ is the single source of truth for
    -- both the copied recipe patch and the PKGBUILD checksum; deriving the hash
    -- here keeps a rebuilt patch from silently failing against a stale pin.
    -- DSH_RUNTIME_PATCH_VARIANT=dev selects the diagnostic build, which keeps
    -- dsh_diag logging in $TMP/dsh-diag.log; the default build carries no
    -- diagnostics.
    local patch_basename = os.getenv("DSH_RUNTIME_PATCH_VARIANT") == "dev"
        and "0001-dsh-private-object-namespace-dev.patch"
        or "0001-dsh-private-object-namespace.patch"
    local patch_source = path.join(integration, patch_basename)
    local patch_hash = hash.sha256(patch_source)
    local process = import("core.base.process")

    os.mkdir(build_root)
    local temp_root = path.join(build_root, "tmp")
    os.mkdir(temp_root)
    local source_cache = path.join(build_root, "source-cache")
    os.mkdir(source_cache)
    if not os.isdir(path.join(packages_repo, ".git")) then
        run_process(process, "git", {
            "clone", "--depth=1", "--filter=blob:none", "--sparse",
            "https://github.com/msys2/MSYS2-packages.git", packages_repo
        })
    end
    run_process(process, "git", {"-C", packages_repo, "sparse-checkout", "set", "msys2-runtime"})

    local revision = capture(process, "git", {"-C", packages_repo, "rev-parse", "HEAD"})
    if revision ~= packages_revision then
        run_process(process, "git", {"-C", packages_repo, "fetch", "--depth=1", "origin", packages_revision})
        run_process(process, "git", {"-C", packages_repo, "checkout", "--detach", "FETCH_HEAD"})
    end
    revision = capture(process, "git", {"-C", packages_repo, "rev-parse", "HEAD"})
    if revision ~= packages_revision then
        raise("MSYS2-packages revision mismatch: " .. revision)
    end

    local package_source = path.join(packages_repo, "msys2-runtime")
    local actual_runtime_commit = read_file(path.join(package_source, "msys2-runtime.commit"))
        :gsub("%s+$", "")
    if actual_runtime_commit ~= runtime_commit then
        raise("runtime source mismatch: expected " .. runtime_commit .. ", got " .. actual_runtime_commit)
    end

    local expected_recipe_root = path.absolute(path.join(build_root, "runtime-package"))
    if path.absolute(recipe_root) ~= expected_recipe_root then
        raise("refusing to replace unexpected build path: " .. recipe_root)
    end
    if os.isdir(recipe_root) then
        run_process(process, "rm", {"-rf", "--", recipe_root})
    end
    os.mkdir(recipe_root)
    run_process(process, "cp", {"-a", package_source, recipe_root})

    local patch_file = path.join(package_dir, patch_name)
    run_process(process, "cp", {patch_source, patch_file})
    local actual_patch_hash = hash.sha256(patch_file)
    if actual_patch_hash ~= patch_hash then
        raise(string.format("DSH patch copy mismatch: source %s, recipe %s",
            tostring(patch_hash), tostring(actual_patch_hash)))
    end
    cprint("Validated DSH patch SHA-256: " .. actual_patch_hash)

    local pkgbuild_file = path.join(package_dir, "PKGBUILD")
    local pkgbuild = read_file(pkgbuild_file):gsub("\r\n", "\n")
    local source_git = "git://sourceware.org/git/newlib-cygwin.git"
    local source_https = "git+https://github.com/cygwin/cygwin.git"
    local source_at = pkgbuild:find(source_git, 1, true)
    if not source_at then
        raise("could not find upstream Cygwin source URL in PKGBUILD")
    end
    pkgbuild = pkgbuild:sub(1, source_at - 1) .. source_https
        .. pkgbuild:sub(source_at + #source_git)
    local patch_anchor = "  0047-uname-report-msys2-runtime-commit-hash-too.patch\n)\nsource="
    local patch_replacement = "  0047-uname-report-msys2-runtime-commit-hash-too.patch\n  "
        .. patch_name .. "\n)\nsource="
    local patch_at = pkgbuild:find(patch_anchor, 1, true)
    if not patch_at then
        raise("could not add DSH patch to official PKGBUILD patch list")
    end
    pkgbuild = pkgbuild:sub(1, patch_at - 1) .. patch_replacement
        .. pkgbuild:sub(patch_at + #patch_anchor)

    local checksums_start = pkgbuild:find("sha256sums=", 1, true)
    local helper_start = pkgbuild:find("\n\n# Helper macros", checksums_start or 1, true)
    if not checksums_start or not helper_start then
        raise("could not locate official PKGBUILD checksums")
    end
    local checksum_block = pkgbuild:sub(checksums_start, helper_start - 1)
    local updated_checksum_block, checksum_count = checksum_block:gsub(
        "'([0-9a-f]+)'%)%s*$",
        "'%1'\n            '" .. patch_hash .. "')",
        1
    )
    if checksum_count ~= 1 then
        raise("could not add DSH patch checksum to official PKGBUILD")
    end
    pkgbuild = pkgbuild:sub(1, checksums_start - 1) .. updated_checksum_block
        .. pkgbuild:sub(helper_start)
    write_file(pkgbuild_file, pkgbuild)

    local bash = os.getenv("MSYS2_BASH")
    if not bash or bash == "" then
        raise("MSYS2_BASH is unset; invoke this task through scripts/xmake-msys2-runtime.sh")
    end
    local envs = {
        MAKEFLAGS = "-j4",
        TMPDIR = to_msys_path(temp_root),
        TMP = to_msys_path(temp_root),
        TEMP = to_msys_path(temp_root),
        SRCDEST = to_msys_path(source_cache)
    }
    for _, name in ipairs({"PATH", "MSYSTEM", "CHERE_INVOKING", "MSYS2_PATH_TYPE", "LC_ALL",
        "http_proxy", "https_proxy", "all_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY",
        "no_proxy", "NO_PROXY"}) do
        envs[name] = os.getenv(name)
    end

    local temp_msys = to_msys_path(temp_root)
    local build_command = table.concat({
        'export TMPDIR="$1" TMP="$1" TEMP="$1"',
        'test -d "$TMPDIR" && test -w "$TMPDIR" || { echo "build temp directory is not writable: $TMPDIR" >&2; exit 73; }',
        'printf "Build temp directory: %s\\n" "$TMPDIR"',
        'perl -MFile::Spec -e \'print "Perl temp directory: ", File::Spec->tmpdir, "\\n"\'',
        "exec makepkg --syncdeps --noconfirm --cleanbuild"
    }, "; ")
    run_process(process, bash, {"-c", build_command, "xmake-msys2-runtime", temp_msys}, {
        curdir = package_dir,
        envs = envs
    })

    cprint("Built runtime packages:")
    for _, artifact in ipairs(os.files(path.join(package_dir, "msys2-runtime-*.pkg.tar.*"))) do
        cprint("  " .. artifact)
    end
end

-- Deploy the freshly built package into the isolated DSH installation.
-- Kept in scripts/deploy-msys2-runtime.sh so it can also run on its own.
local function deploy_runtime(project_root)
    local process = import("core.base.process")
    local script = path.join(project_root, "scripts", "deploy-msys2-runtime.sh")
    if not os.isfile(script) then
        raise("deploy script not found: " .. script)
    end
    local bash = os.getenv("MSYS2_BASH")
    if not bash or bash == "" then
        raise("MSYS2_BASH is unset; invoke this task through scripts/xmake-msys2-runtime.sh")
    end
    local envs = {}
    for _, name in ipairs({"PATH", "MSYSTEM", "CHERE_INVOKING", "MSYS2_PATH_TYPE", "LC_ALL",
        "DSH_MSYS2_RUNTIME_ROOT", "DSH_MSYS2_RUNTIME_BUILD_ROOT", "TMPDIR", "TMP", "TEMP"}) do
        envs[name] = os.getenv(name)
    end
    cprint("Deploying the patched runtime package:")
    run_process(process, bash, {to_msys_path(script)}, {
        curdir = project_root,
        envs = envs
    })
end

function main()
    local option = import("core.base.option")
    local check_only = option.get("check")
    local install = option.get("install")
    local project_root = os.projectdir()

    if os.getenv("MSYSTEM") ~= "UCRT64" then
        raise("Run through scripts/xmake-msys2-runtime.sh from MSYS2 UCRT64.")
    end

    check_toolchain(project_root)
    if check_only then
        cprint("${color.success}MSYS2 runtime build toolchain is ready.${clear}")
        return
    end

    build_runtime(project_root)
    cprint("${color.success}Patched MSYS2 runtime package build completed.${clear}")

    if install then
        deploy_runtime(project_root)
        cprint("${color.success}Patched MSYS2 runtime deployed to the isolated root.${clear}")
    end
end
