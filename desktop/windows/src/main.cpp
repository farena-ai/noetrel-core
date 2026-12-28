// Noetrel Core Native Windows Desktop Shell (Win32 + Microsoft Edge WebView2).
// Supervises the bundled Node 24 Noetrel Core server on 127.0.0.1:7880 inside a Job Object,
// performs automatic loopback desktop session handoff, and provides a native dark titlebar + tray.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellapi.h>
#include <shlobj.h>
#include <shlwapi.h>
#include <dwmapi.h>
#include <winhttp.h>
#include <wrl.h>
#include <WebView2.h>
#include <string>
#include <fstream>
#include <thread>
#include <atomic>

using Microsoft::WRL::Callback;
using Microsoft::WRL::ComPtr;

namespace {

constexpr UINT WM_TRAY = WM_APP + 1;
constexpr UINT WM_SERVER_READY = WM_APP + 2;
constexpr UINT ID_TRAY_SHOW = 1001;
constexpr UINT ID_TRAY_BROWSER = 1002;
constexpr UINT ID_TRAY_RESTART = 1003;
constexpr UINT ID_TRAY_QUIT = 1004;
constexpr DWORD PORT = 7880;
constexpr COLORREF BG_COLOR = RGB(14, 17, 22);

HWND g_hwnd = nullptr;
ComPtr<ICoreWebView2Controller> g_controller;
ComPtr<ICoreWebView2> g_webview;
HANDLE g_job = nullptr;
HANDLE g_nodeProc = nullptr;
NOTIFYICONDATAW g_tray{};
std::atomic<bool> g_quitting{false};
std::wstring g_appDir;
std::wstring g_dataDir;

std::wstring GetExeDir() {
  wchar_t buf[MAX_PATH]{};
  GetModuleFileNameW(nullptr, buf, MAX_PATH);
  PathRemoveFileSpecW(buf);
  return std::wstring(buf);
}

std::wstring GetLocalDataDir() {
  wchar_t path[MAX_PATH]{};
  if (SUCCEEDED(SHGetFolderPathW(nullptr, CSIDL_LOCAL_APPDATA, nullptr, 0, path))) {
    std::wstring base = std::wstring(path) + L"\\NoetrelCore";
    CreateDirectoryW(base.c_str(), nullptr);
    std::wstring data = base + L"\\data";
    CreateDirectoryW(data.c_str(), nullptr);
    return data;
  }
  return g_appDir + L"\\data-core";
}

bool CheckServerHealth() {
  HINTERNET hSession = WinHttpOpen(L"NoetrelCoreDesktop/1.0", WINHTTP_ACCESS_TYPE_NO_PROXY, nullptr, nullptr, 0);
  if (!hSession) return false;
  WinHttpSetTimeouts(hSession, 800, 800, 800, 800);
  HINTERNET hConnect = WinHttpConnect(hSession, L"127.0.0.1", static_cast<INTERNET_PORT>(PORT), 0);
  if (!hConnect) { WinHttpCloseHandle(hSession); return false; }
  HINTERNET hReq = WinHttpOpenRequest(hConnect, L"GET", L"/api/health", nullptr, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, 0);
  bool ok = false;
  if (hReq && WinHttpSendRequest(hReq, WINHTTP_NO_ADDITIONAL_HEADERS, 0, nullptr, 0, 0, 0) && WinHttpReceiveResponse(hReq, nullptr)) {
    DWORD status = 0, sz = sizeof(status);
    if (WinHttpQueryHeaders(hReq, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, nullptr, &status, &sz, nullptr)) {
      ok = (status == 200);
    }
  }
  if (hReq) WinHttpCloseHandle(hReq);
  WinHttpCloseHandle(hConnect);
  WinHttpCloseHandle(hSession);
  return ok;
}

std::wstring ReadDesktopToken() {
  std::wstring tokPath = g_dataDir + L"\\desktop-session.token";
  std::ifstream in(tokPath);
  if (!in.is_open()) return L"";
  std::string line;
  std::getline(in, line);
  while (!line.empty() && (line.back() == '\r' || line.back() == '\n' || line.back() == ' ')) line.pop_back();
  if (line.empty()) return L"";
  int len = MultiByteToWideChar(CP_UTF8, 0, line.c_str(), -1, nullptr, 0);
  std::wstring out(len > 0 ? len - 1 : 0, L'\0');
  if (len > 1) MultiByteToWideChar(CP_UTF8, 0, line.c_str(), -1, out.data(), len);
  return out;
}

void StopNodeServer() {
  if (g_nodeProc) {
    TerminateProcess(g_nodeProc, 0);
    CloseHandle(g_nodeProc);
    g_nodeProc = nullptr;
  }
  if (g_job) {
    CloseHandle(g_job);
    g_job = nullptr;
  }
}

void StartNodeServer() {
  StopNodeServer();
  std::wstring nodeExe = g_appDir + L"\\node\\node.exe";
  std::wstring serverEntry = g_appDir + L"\\server\\src\\main.ts";
  std::wstring serverDir = g_appDir + L"\\server";
  if (GetFileAttributesW(nodeExe.c_str()) == INVALID_FILE_ATTRIBUTES) {
    // Dev fallback: system node + repo root
    nodeExe = L"node.exe";
    serverDir = g_appDir + L"\\..\\..\\..";
    serverEntry = serverDir + L"\\src\\main.ts";
  }

  SetEnvironmentVariableW(L"NOETREL_CORE_HOST", L"127.0.0.1");
  SetEnvironmentVariableW(L"NOETREL_CORE_PORT", L"7880");
  SetEnvironmentVariableW(L"NOETREL_CORE_DATA", g_dataDir.c_str());
  SetEnvironmentVariableW(L"NOETREL_CORE_DESKTOP_BOOTSTRAP", L"1");

  g_job = CreateJobObjectW(nullptr, nullptr);
  if (g_job) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli{};
    jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    SetInformationJobObject(g_job, JobObjectExtendedLimitInformation, &jeli, sizeof(jeli));
  }

  std::wstring cmd = L"\"" + nodeExe + L"\" \"" + serverEntry + L"\"";
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  si.dwFlags = STARTF_USESHOWWINDOW;
  si.wShowWindow = SW_HIDE;
  PROCESS_INFORMATION pi{};
  if (CreateProcessW(nullptr, cmd.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, serverDir.c_str(), &si, &pi)) {
    if (g_job) AssignProcessToJobObject(g_job, pi.hProcess);
    CloseHandle(pi.hThread);
    g_nodeProc = pi.hProcess;
  }
}

std::wstring BuildTargetUrl() {
  std::wstring tok = ReadDesktopToken();
  if (!tok.empty()) return L"http://127.0.0.1:7880/desktop-auth?token=" + tok;
  return L"http://127.0.0.1:7880/";
}

void NavigateWorkbench() {
  if (!g_webview) return;
  g_webview->Navigate(BuildTargetUrl().c_str());
}

void LaunchHealthWaiter() {
  std::thread([]() {
    for (int i = 0; i < 60 && !g_quitting.load(); ++i) {
      if (CheckServerHealth()) {
        if (g_hwnd) PostMessageW(g_hwnd, WM_SERVER_READY, 0, 0);
        return;
      }
      Sleep(250);
    }
    if (g_hwnd && !g_quitting.load()) PostMessageW(g_hwnd, WM_SERVER_READY, 0, 0);
  }).detach();
}

void InitWebView(HWND hwnd) {
  std::wstring wvUserData = g_dataDir + L"\\webview2";
  CreateCoreWebView2EnvironmentWithOptions(
    nullptr,
    wvUserData.c_str(),
    nullptr,
    Callback<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler>(
      [hwnd](HRESULT result, ICoreWebView2Environment* env) -> HRESULT {
        if (FAILED(result) || !env) {
          MessageBoxW(hwnd, L"Microsoft Edge WebView2 Runtime is required to display Noetrel Core.", L"Noetrel Core", MB_ICONERROR);
          return result;
        }
        return env->CreateCoreWebView2Controller(
          hwnd,
          Callback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>(
            [hwnd](HRESULT res2, ICoreWebView2Controller* controller) -> HRESULT {
              if (FAILED(res2) || !controller) return res2;
              g_controller = controller;
              g_controller->get_CoreWebView2(&g_webview);

              ComPtr<ICoreWebView2Controller2> ctrl2;
              if (SUCCEEDED(g_controller.As(&ctrl2))) {
                COREWEBVIEW2_COLOR bg{255, 14, 17, 22};
                ctrl2->put_DefaultBackgroundColor(bg);
              }
              RECT bounds{};
              GetClientRect(hwnd, &bounds);
              g_controller->put_Bounds(bounds);

              if (CheckServerHealth()) {
                NavigateWorkbench();
              } else {
                g_webview->NavigateToString(
                  L"<html><body style='background:#0e1116;color:#e6edf3;font-family:Segoe UI,sans-serif;display:grid;place-items:center;height:100vh;margin:0'>"
                  L"<div style='text-align:center'><h2 style='color:#22d3ee;margin:0'>Noetrel Core</h2>"
                  L"<p style='color:#8b949e'>Starting local engineering &amp; business harness on 127.0.0.1:7880...</p></div></body></html>"
                );
              }
              return S_OK;
            }).Get());
      }).Get());
}

void ShowTrayMenu(HWND hwnd) {
  HMENU menu = CreatePopupMenu();
  AppendMenuW(menu, MF_STRING, ID_TRAY_SHOW, L"Open Noetrel Core");
  AppendMenuW(menu, MF_STRING, ID_TRAY_BROWSER, L"Open in Browser (127.0.0.1:7880)");
  AppendMenuW(menu, MF_STRING, ID_TRAY_RESTART, L"Restart Core Server");
  AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
  AppendMenuW(menu, MF_STRING, ID_TRAY_QUIT, L"Quit Noetrel Core");
  POINT pt{};
  GetCursorPos(&pt);
  SetForegroundWindow(hwnd);
  TrackPopupMenu(menu, TPM_RIGHTBUTTON, pt.x, pt.y, 0, hwnd, nullptr);
  DestroyMenu(menu);
}

LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
  switch (msg) {
    case WM_SIZE:
      if (g_controller) {
        RECT bounds{};
        GetClientRect(hwnd, &bounds);
        g_controller->put_Bounds(bounds);
      }
      return 0;
    case WM_SERVER_READY:
      NavigateWorkbench();
      return 0;
    case WM_TRAY:
      if (lp == WM_LBUTTONDBLCLK || lp == WM_LBUTTONUP) {
        ShowWindow(hwnd, SW_RESTORE);
        SetForegroundWindow(hwnd);
      } else if (lp == WM_RBUTTONUP) {
        ShowTrayMenu(hwnd);
      }
      return 0;
    case WM_COMMAND:
      switch (LOWORD(wp)) {
        case ID_TRAY_SHOW:
          ShowWindow(hwnd, SW_RESTORE);
          SetForegroundWindow(hwnd);
          break;
        case ID_TRAY_BROWSER:
          ShellExecuteW(nullptr, L"open", BuildTargetUrl().c_str(), nullptr, nullptr, SW_SHOWNORMAL);
          break;
        case ID_TRAY_RESTART:
          StartNodeServer();
          LaunchHealthWaiter();
          break;
        case ID_TRAY_QUIT:
          g_quitting = true;
          DestroyWindow(hwnd);
          break;
      }
      return 0;
    case WM_CLOSE:
      g_quitting = true;
      DestroyWindow(hwnd);
      return 0;
    case WM_DESTROY:
      Shell_NotifyIconW(NIM_DELETE, &g_tray);
      StopNodeServer();
      PostQuitMessage(0);
      return 0;
  }
  return DefWindowProcW(hwnd, msg, wp, lp);
}

} // namespace

int WINAPI wWinMain(HINSTANCE hInst, HINSTANCE, LPWSTR, int nCmdShow) {
  HANDLE mutex = CreateMutexW(nullptr, TRUE, L"Local\\NoetrelCore_Desktop_SingleInstance");
  if (GetLastError() == ERROR_ALREADY_EXISTS) {
    HWND existing = FindWindowW(L"NoetrelCoreWindow", nullptr);
    if (existing) {
      ShowWindow(existing, SW_RESTORE);
      SetForegroundWindow(existing);
    }
    if (mutex) CloseHandle(mutex);
    return 0;
  }

  CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
  g_appDir = GetExeDir();
  g_dataDir = GetLocalDataDir();

  if (!CheckServerHealth()) {
    StartNodeServer();
  }

  WNDCLASSEXW wc{};
  wc.cbSize = sizeof(wc);
  wc.lpfnWndProc = WndProc;
  wc.hInstance = hInst;
  wc.hIcon = LoadIconW(hInst, MAKEINTRESOURCEW(1));
  wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
  wc.hbrBackground = CreateSolidBrush(BG_COLOR);
  wc.lpszClassName = L"NoetrelCoreWindow";
  RegisterClassExW(&wc);

  g_hwnd = CreateWindowExW(
    0,
    L"NoetrelCoreWindow",
    L"Noetrel Core — Engineering & Business Harness",
    WS_OVERLAPPEDWINDOW,
    CW_USEDEFAULT, CW_USEDEFAULT, 1360, 860,
    nullptr, nullptr, hInst, nullptr
  );

  // Immersive dark mode titlebar (Windows 10/11)
  BOOL dark = TRUE;
  DwmSetWindowAttribute(g_hwnd, 20 /* DWMWA_USE_IMMERSIVE_DARK_MODE */, &dark, sizeof(dark));

  g_tray.cbSize = sizeof(g_tray);
  g_tray.hWnd = g_hwnd;
  g_tray.uID = 1;
  g_tray.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
  g_tray.uCallbackMessage = WM_TRAY;
  g_tray.hIcon = wc.hIcon;
  lstrcpynW(g_tray.szTip, L"Noetrel Core (127.0.0.1:7880)", ARRAYSIZE(g_tray.szTip));
  Shell_NotifyIconW(NIM_ADD, &g_tray);

  ShowWindow(g_hwnd, nCmdShow);
  UpdateWindow(g_hwnd);
  InitWebView(g_hwnd);
  LaunchHealthWaiter();

  MSG msg{};
  while (GetMessageW(&msg, nullptr, 0, 0)) {
    TranslateMessage(&msg);
    DispatchMessageW(&msg);
  }

  CoUninitialize();
  if (mutex) CloseHandle(mutex);
  return 0;
}
