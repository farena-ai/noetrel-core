cmake_minimum_required(VERSION 3.20)
project(NoetrelCoreDesktop CXX)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")

if(NOT DEFINED WV2_DIR)
  set(WV2_DIR "${CMAKE_SOURCE_DIR}/third_party/webview2/build/native")
endif()

if(NOT CORE_APP_VERSION AND EXISTS "${CMAKE_SOURCE_DIR}/../../package.json")
  file(READ "${CMAKE_SOURCE_DIR}/../../package.json" CORE_PKG_JSON)
  string(JSON CORE_APP_VERSION GET "${CORE_PKG_JSON}" version)
endif()
if(NOT CORE_APP_VERSION)
  set(CORE_APP_VERSION "1.0.0")
endif()

string(REGEX MATCHALL "[0-9]+" CORE_VPARTS "${CORE_APP_VERSION}.0.0.0")
list(GET CORE_VPARTS 0 CORE_V1)
list(GET CORE_VPARTS 1 CORE_V2)
list(GET CORE_VPARTS 2 CORE_V3)

add_executable(NoetrelCore WIN32 src/main.cpp src/core.rc)
target_include_directories(NoetrelCore PRIVATE "${WV2_DIR}/include" src)
target_link_libraries(NoetrelCore PRIVATE
  "${WV2_DIR}/x64/WebView2LoaderStatic.lib"
  user32 gdi32 shell32 shlwapi ole32 dwmapi winhttp advapi32
)
target_compile_definitions(NoetrelCore PRIVATE
  UNICODE _UNICODE
  CORE_APP_VERSION="${CORE_APP_VERSION}"
  CORE_VERSION_COMMAS=${CORE_V1},${CORE_V2},${CORE_V3},0
)
target_compile_options(NoetrelCore PRIVATE /W4 /permissive- /utf-8)
target_link_options(NoetrelCore PRIVATE /MANIFEST:NO)
