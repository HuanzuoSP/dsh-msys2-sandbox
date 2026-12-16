// Research-only probe for the DSH/MSYS2 private object-directory route.
// Creates unique temporary object-directory children, gives one capability
// SID access plus a Low mandatory label, and checks that a DSH-shaped
// write-restricted Low token can open/create within them while a token without
// that SID cannot. It does not edit any existing object-directory DACL.

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <winternl.h>
#include <sddl.h>
#include <aclapi.h>
#include <namespaceapi.h>
#include <cstdio>
#include <stdexcept>
#include <string>
#include <vector>

using NtCreateDirectoryObjectFn = NTSTATUS (NTAPI *)(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES);
using NtCreateEventFn = NTSTATUS (NTAPI *)(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, int, BOOLEAN);
using NtCloseFn = NTSTATUS (NTAPI *)(HANDLE);
using NtStatusToDosErrorFn = ULONG (WINAPI *)(NTSTATUS);

// Mirrors CYG_SHARED_DIR_ACCESS from the MSYS2 runtime: QUERY, TRAVERSE,
// CREATE_SUBDIRECTORY, CREATE_OBJECT, and READ_CONTROL (no WRITE_DAC/OWNER).
static constexpr ACCESS_MASK DIRECTORY_ALL_ACCESS_PROBE = 0x0002000F;
static constexpr ACCESS_MASK EVENT_ALL_ACCESS_PROBE = 0x001F0003;
static constexpr ULONG OBJ_CASE_INSENSITIVE_PROBE = 0x00000040;
static constexpr ULONG OBJ_OPENIF_PROBE = 0x00000080;
static constexpr ULONG WRITE_RESTRICTED_PROBE = 0x00000008;
static constexpr ULONG DISABLE_MAX_PRIVILEGE_PROBE = 0x00000001;

static NtCreateDirectoryObjectFn ntCreateDirectoryObject;
static NtCreateEventFn ntCreateEvent;
static NtCloseFn ntClose;
static NtStatusToDosErrorFn ntStatusToDosError;

static std::wstring sidString(PSID sid) {
  LPWSTR text = nullptr;
  if (!ConvertSidToStringSidW(sid, &text)) throw GetLastError();
  std::wstring result(text);
  LocalFree(text);
  return result;
}

static std::wstring tokenSid(HANDLE token, TOKEN_INFORMATION_CLASS kind) {
  DWORD needed = 0;
  GetTokenInformation(token, kind, nullptr, 0, &needed);
  std::vector<BYTE> buffer(needed);
  if (!GetTokenInformation(token, kind, buffer.data(), needed, &needed)) throw GetLastError();
  if (kind == TokenUser) return sidString(reinterpret_cast<TOKEN_USER *>(buffer.data())->User.Sid);
  auto *groups = reinterpret_cast<TOKEN_GROUPS *>(buffer.data());
  for (DWORD i = 0; i < groups->GroupCount; ++i) {
    if ((groups->Groups[i].Attributes & SE_GROUP_LOGON_ID) == SE_GROUP_LOGON_ID)
      return sidString(groups->Groups[i].Sid);
  }
  throw std::runtime_error("current token has no logon SID");
}

static std::wstring sddlFor(const std::wstring &capabilitySid, bool everyone) {
  // Authenticated Users is in the ordinary token but deliberately omitted
  // from DSH's restricting-SID list. It passes the first access check, while
  // only the per-session SID can pass the restricted-token check for the root.
  std::wstring sddl = L"D:(A;OICI;0x0002000F;;;AU)";
  if (everyone) sddl += L"(A;OICI;0x0002000F;;;WD)";
  sddl += L"(A;OICI;0x0002000F;;;" + capabilitySid + L")S:(ML;OICI;NW;;;LW)";
  return sddl;
}

static PSECURITY_DESCRIPTOR securityDescriptor(const std::wstring &capabilitySid,
                                                bool everyone) {
  PSECURITY_DESCRIPTOR sd = nullptr;
  const auto sddl = sddlFor(capabilitySid, everyone);
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &sd, nullptr))
    throw GetLastError();
  return sd;
}

static HANDLE makeBoundaryForSid(const std::wstring &sidText) {
  HANDLE boundary = CreateBoundaryDescriptorW(L"dsh-msys-namespace-probe", 0);
  if (!boundary) throw GetLastError();
  PSID sid = nullptr;
  if (!ConvertStringSidToSidW(sidText.c_str(), &sid)) {
    const auto error = GetLastError();
    DeleteBoundaryDescriptor(boundary);
    throw error;
  }
  if (!AddSIDToBoundaryDescriptor(&boundary, sid)) {
    const auto error = GetLastError();
    LocalFree(sid);
    DeleteBoundaryDescriptor(boundary);
    throw error;
  }
  LocalFree(sid);
  return boundary;
}

static UNICODE_STRING unicodeString(const std::wstring &value) {
  UNICODE_STRING result{};
  result.Buffer = const_cast<PWSTR>(value.c_str());
  result.Length = static_cast<USHORT>(value.size() * sizeof(wchar_t));
  result.MaximumLength = static_cast<USHORT>(result.Length + sizeof(wchar_t));
  return result;
}

static NTSTATUS createDirectoryRelative(HANDLE parent, const std::wstring &name,
                                        PSECURITY_DESCRIPTOR sd, ULONG attributes,
                                        PHANDLE handle) {
  auto objectName = unicodeString(name);
  OBJECT_ATTRIBUTES oa{};
  oa.Length = sizeof(oa);
  oa.RootDirectory = parent;
  oa.ObjectName = &objectName;
  oa.Attributes = attributes;
  oa.SecurityDescriptor = sd;
  return ntCreateDirectoryObject(handle, DIRECTORY_ALL_ACCESS_PROBE, &oa);
}

static HANDLE restrictedToken(HANDLE source, const std::wstring &capabilitySid,
                              bool includeCapability) {
  DWORD userBytes = 0;
  GetTokenInformation(source, TokenUser, nullptr, 0, &userBytes);
  std::vector<BYTE> userBuffer(userBytes);
  if (!GetTokenInformation(source, TokenUser, userBuffer.data(), userBytes, &userBytes)) throw GetLastError();

  DWORD groupsBytes = 0;
  GetTokenInformation(source, TokenGroups, nullptr, 0, &groupsBytes);
  std::vector<BYTE> groupsBuffer(groupsBytes);
  if (!GetTokenInformation(source, TokenGroups, groupsBuffer.data(), groupsBytes, &groupsBytes)) throw GetLastError();
  auto *groups = reinterpret_cast<TOKEN_GROUPS *>(groupsBuffer.data());
  PSID logonSid = nullptr;
  for (DWORD i = 0; i < groups->GroupCount; ++i) {
    if ((groups->Groups[i].Attributes & SE_GROUP_LOGON_ID) == SE_GROUP_LOGON_ID) {
      logonSid = groups->Groups[i].Sid;
      break;
    }
  }
  if (!logonSid) throw std::runtime_error("logon SID missing");

  PSID worldSid = nullptr;
  if (!ConvertStringSidToSidW(L"S-1-1-0", &worldSid)) throw GetLastError();
  PSID capability = nullptr;
  if (!ConvertStringSidToSidW(capabilitySid.c_str(), &capability)) {
    LocalFree(worldSid);
    throw GetLastError();
  }

  std::vector<SID_AND_ATTRIBUTES> restricting;
  restricting.push_back({logonSid, 0});
  restricting.push_back({worldSid, 0});
  if (includeCapability) restricting.push_back({capability, 0});

  HANDLE result = nullptr;
  const auto created = CreateRestrictedToken(source,
      DISABLE_MAX_PRIVILEGE_PROBE | WRITE_RESTRICTED_PROBE,
      0, nullptr, 0, nullptr,
      static_cast<DWORD>(restricting.size()), restricting.data(), &result);
  LocalFree(worldSid);
  LocalFree(capability);
  if (!created) {
    const auto error = GetLastError();
    std::fwprintf(stderr, L"CreateRestrictedToken failed win32=%lu\n", error);
    throw error;
  }

  PSID lowSid = nullptr;
  if (!ConvertStringSidToSidW(L"S-1-16-4096", &lowSid)) {
    CloseHandle(result);
    throw GetLastError();
  }
  const DWORD lowBytes = GetLengthSid(lowSid);
  std::vector<BYTE> labelBuffer(sizeof(TOKEN_MANDATORY_LABEL) + lowBytes);
  auto *label = reinterpret_cast<TOKEN_MANDATORY_LABEL *>(labelBuffer.data());
  label->Label.Sid = labelBuffer.data() + sizeof(TOKEN_MANDATORY_LABEL);
  label->Label.Attributes = SE_GROUP_INTEGRITY;
  if (!CopySid(lowBytes, label->Label.Sid, lowSid)) {
    const auto error = GetLastError();
    LocalFree(lowSid);
    CloseHandle(result);
    throw error;
  }
  LocalFree(lowSid);
  if (!SetTokenInformation(result, TokenIntegrityLevel, label, static_cast<DWORD>(labelBuffer.size()))) {
    const auto error = GetLastError();
    std::fwprintf(stderr, L"SetTokenInformation(TokenIntegrityLevel) failed win32=%lu bytes=%lu\n", error, static_cast<DWORD>(labelBuffer.size()));
    CloseHandle(result);
    throw error;
  }
  return result;
}

static int runPrivateChild(const std::wstring &alias, const std::wstring &capabilitySid) {
  HANDLE boundary = nullptr;
  HANDLE token = nullptr;
  std::wstring logonSid;
  if (OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) {
    try { logonSid = tokenSid(token, TokenGroups); }
    catch (DWORD error) { CloseHandle(token); return 30 + static_cast<int>(error); }
    catch (...) { CloseHandle(token); return 30; }
    CloseHandle(token);
  }
  if (logonSid.empty()) return 30;
  try { boundary = makeBoundaryForSid(logonSid); }
  catch (DWORD error) {
    std::fwprintf(stderr, L"child boundary creation failed win32=%lu\n", error);
    return 31;
  }
  HANDLE ns = OpenPrivateNamespaceW(boundary, alias.c_str());
  const DWORD openError = ns ? ERROR_SUCCESS : GetLastError();
  DeleteBoundaryDescriptor(boundary);
  std::wprintf(L"child OpenPrivateNamespace handle=%p win32=%lu\n", ns, openError);
  if (!ns) return 32;

  auto *directorySd = securityDescriptor(capabilitySid, true);
  HANDLE sharedDirectory = nullptr;
  const auto directoryStatus = createDirectoryRelative(ns, L"msys-shared-probe", directorySd,
      OBJ_CASE_INSENSITIVE_PROBE | OBJ_OPENIF_PROBE, &sharedDirectory);
  LocalFree(directorySd);
  std::wprintf(L"child create MSYS directory through opened namespace status=0x%08lx win32=%lu\n",
      static_cast<ULONG>(directoryStatus), ntStatusToDosError(directoryStatus));
  if (directoryStatus < 0 || !sharedDirectory) {
    ClosePrivateNamespace(ns, 0);
    return 34;
  }
  auto eventName = unicodeString(L"msys-event-probe");
  OBJECT_ATTRIBUTES oa{};
  oa.Length = sizeof(oa);
  oa.RootDirectory = sharedDirectory;
  oa.ObjectName = &eventName;
  oa.Attributes = OBJ_CASE_INSENSITIVE_PROBE | OBJ_OPENIF_PROBE;
  oa.SecurityDescriptor = securityDescriptor(capabilitySid, true);
  HANDLE eventHandle = nullptr;
  const auto eventStatus = ntCreateEvent(&eventHandle, EVENT_ALL_ACCESS_PROBE, &oa, 0, FALSE);
  LocalFree(oa.SecurityDescriptor);
  std::wprintf(L"child create object inside private namespace status=0x%08lx win32=%lu\n",
      static_cast<ULONG>(eventStatus), ntStatusToDosError(eventStatus));
  if (eventHandle) ntClose(eventHandle);
  ntClose(sharedDirectory);
  ClosePrivateNamespace(ns, 0);
  return eventStatus < 0 ? 35 : 0;
}

static int runInheritedPrivateChild(HANDLE ns, const std::wstring &capabilitySid) {
  if (!ns || ns == INVALID_HANDLE_VALUE) {
    std::fwprintf(stderr, L"inherited namespace handle is invalid\n");
    return 41;
  }
  auto *directorySd = securityDescriptor(capabilitySid, true);
  HANDLE sharedDirectory = nullptr;
  const auto sharedStatus = createDirectoryRelative(ns, L"msys-shared-probe", directorySd,
      OBJ_CASE_INSENSITIVE_PROBE | OBJ_OPENIF_PROBE, &sharedDirectory);
  std::wprintf(L"child create MSYS shared directory status=0x%08lx win32=%lu\n",
      static_cast<ULONG>(sharedStatus), ntStatusToDosError(sharedStatus));
  if (sharedStatus < 0 || !sharedDirectory) { LocalFree(directorySd); return 42; }
  HANDLE sessionDirectory = nullptr;
  const auto sessionStatus = createDirectoryRelative(sharedDirectory, L"session-1", directorySd,
      OBJ_CASE_INSENSITIVE_PROBE | OBJ_OPENIF_PROBE, &sessionDirectory);
  LocalFree(directorySd);
  std::wprintf(L"child create MSYS session directory status=0x%08lx win32=%lu\n",
      static_cast<ULONG>(sessionStatus), ntStatusToDosError(sessionStatus));
  if (sessionStatus < 0 || !sessionDirectory) { ntClose(sharedDirectory); return 43; }
  auto eventName = unicodeString(L"msys-object-probe");
  OBJECT_ATTRIBUTES oa{};
  oa.Length = sizeof(oa);
  oa.RootDirectory = sessionDirectory;
  oa.ObjectName = &eventName;
  oa.Attributes = OBJ_CASE_INSENSITIVE_PROBE | OBJ_OPENIF_PROBE;
  oa.SecurityDescriptor = securityDescriptor(capabilitySid, true);
  HANDLE eventHandle = nullptr;
  const auto status = ntCreateEvent(&eventHandle, EVENT_ALL_ACCESS_PROBE, &oa, 0, FALSE);
  LocalFree(oa.SecurityDescriptor);
  std::wprintf(L"child create object via inherited private namespace handle=%p status=0x%08lx win32=%lu\n",
      ns, static_cast<ULONG>(status), ntStatusToDosError(status));
  if (eventHandle) ntClose(eventHandle);
  ntClose(sessionDirectory);
  ntClose(sharedDirectory);
  return status < 0 ? 44 : 0;
}

static int spawnRestricted(const std::wstring &exe, const std::wstring &path,
                           const std::wstring &capabilitySid, bool includeCapability,
                           bool privateNamespace = false, HANDLE inheritedNamespace = nullptr) {
  HANDLE source = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_DUPLICATE | TOKEN_ASSIGN_PRIMARY |
      TOKEN_ADJUST_DEFAULT | TOKEN_ADJUST_SESSIONID, &source)) return static_cast<int>(GetLastError());
  HANDLE token = nullptr;
  try { token = restrictedToken(source, capabilitySid, includeCapability); }
  catch (DWORD error) {
    std::fwprintf(stderr, L"restricted token setup failed win32=%lu\n", error);
    CloseHandle(source);
    return 1000 + static_cast<int>(error);
  }
  CloseHandle(source);

  std::wstring command;
  if (inheritedNamespace) {
    wchar_t handleText[32]{};
    swprintf_s(handleText, L"0x%llx", static_cast<unsigned long long>(reinterpret_cast<uintptr_t>(inheritedNamespace)));
    command = L"\"" + exe + L"\" --private-handle " + handleText + L" \"" + capabilitySid + L"\"";
  } else {
    const auto childMode = privateNamespace ? L" --private \"" : L" --child \"";
    command = L"\"" + exe + L"\"" + childMode + path + L"\" \"" + capabilitySid + L"\"";
  }
  STARTUPINFOW startup{};
  startup.cb = sizeof(startup);
  PROCESS_INFORMATION process{};
  const BOOL created = CreateProcessAsUserW(token, exe.c_str(), command.data(), nullptr, nullptr, TRUE,
      CREATE_UNICODE_ENVIRONMENT, nullptr, nullptr, &startup, &process);
  const DWORD createError = created ? ERROR_SUCCESS : GetLastError();
  CloseHandle(token);
  if (!created) {
    std::fwprintf(stderr, L"CreateProcessAsUserW failed win32=%lu\n", createError);
    return 2000 + static_cast<int>(createError);
  }
  WaitForSingleObject(process.hProcess, INFINITE);
  DWORD exitCode = 0;
  GetExitCodeProcess(process.hProcess, &exitCode);
  CloseHandle(process.hThread);
  CloseHandle(process.hProcess);
  return static_cast<int>(exitCode);
}

int wmain(int argc, wchar_t **argv) {
  auto ntdll = GetModuleHandleW(L"ntdll.dll");
  ntCreateDirectoryObject = reinterpret_cast<NtCreateDirectoryObjectFn>(GetProcAddress(ntdll, "NtCreateDirectoryObject"));
  ntCreateEvent = reinterpret_cast<NtCreateEventFn>(GetProcAddress(ntdll, "NtCreateEvent"));
  ntClose = reinterpret_cast<NtCloseFn>(GetProcAddress(ntdll, "NtClose"));
  ntStatusToDosError = reinterpret_cast<NtStatusToDosErrorFn>(GetProcAddress(ntdll, "RtlNtStatusToDosError"));
  if (!ntCreateDirectoryObject || !ntCreateEvent || !ntClose || !ntStatusToDosError) return 2;

  if (argc == 4 && std::wstring(argv[1]) == L"--private")
    return runPrivateChild(argv[2], argv[3]);
  if (argc == 4 && std::wstring(argv[1]) == L"--private-handle")
    return runInheritedPrivateChild(reinterpret_cast<HANDLE>(wcstoull(argv[2], nullptr, 0)), argv[3]);

  HANDLE currentToken = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_DUPLICATE | TOKEN_ASSIGN_PRIMARY |
      TOKEN_ADJUST_DEFAULT | TOKEN_ADJUST_SESSIONID, &currentToken)) return static_cast<int>(GetLastError());
  const auto logonSid = tokenSid(currentToken, TokenGroups);
  const auto capabilitySid = std::wstring(L"S-1-5-21-2839596815-1592724952-695441905-777001");
  GUID guid{};
  CoCreateGuid(&guid);
  wchar_t guidText[64]{};
  StringFromGUID2(guid, guidText, 64);
  const auto leaf = std::wstring(L"DshMsysProbe-") + guidText;
  std::wstring exe(32768, L'\0');
  const auto exeLength = GetModuleFileNameW(nullptr, exe.data(), static_cast<DWORD>(exe.size()));
  exe.resize(exeLength);

  HANDLE boundary = nullptr;
  try { boundary = makeBoundaryForSid(logonSid); }
  catch (DWORD error) {
    std::fwprintf(stderr, L"parent boundary creation failed win32=%lu\n", error);
    CloseHandle(currentToken);
    return 3;
  }
  auto *privateSd = securityDescriptor(capabilitySid, false);
  SECURITY_ATTRIBUTES privateAttributes{sizeof(privateAttributes), privateSd, FALSE};
  HANDLE privateNamespace = CreatePrivateNamespaceW(&privateAttributes, boundary, leaf.c_str());
  const DWORD privateError = privateNamespace ? ERROR_SUCCESS : GetLastError();
  std::wprintf(L"host CreatePrivateNamespace alias=%ls handle=%p win32=%lu\n", leaf.c_str(), privateNamespace, privateError);
  if (privateNamespace) {
    const int openAllowed = spawnRestricted(exe, leaf, capabilitySid, true, true);
    const int openDenied = spawnRestricted(exe, leaf, capabilitySid, false, true);
    std::wprintf(L"private namespace OpenPrivateNamespace with session SID exit=%d; without SID exit=%d (expected success then access denial)\n", openAllowed, openDenied);
    SetHandleInformation(privateNamespace, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
    const int inherited = spawnRestricted(exe, leaf, capabilitySid, true, false, privateNamespace);
    const int inheritedWithoutSid = spawnRestricted(exe, leaf, capabilitySid, false, false, privateNamespace);
    std::wprintf(L"low restricted child with session SID using inherited namespace handle exit=%d\n", inherited);
    std::wprintf(L"low restricted child without session SID using inherited namespace handle exit=%d\n", inheritedWithoutSid);
    ClosePrivateNamespace(privateNamespace, 1);
  }
  LocalFree(privateSd);
  DeleteBoundaryDescriptor(boundary);
  CloseHandle(currentToken);
  return 0;
}
