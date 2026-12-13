cmake_minimum_required(VERSION 3.20)

set(PICO_BOARD cortex_probe_blackpill CACHE STRING "Pico SDK board")
list(APPEND PICO_BOARD_HEADER_DIRS "${CMAKE_CURRENT_LIST_DIR}/boards")
if(NOT DEFINED PICOTOOL_FETCH_FROM_GIT_PATH AND "$ENV{PICOTOOL_FETCH_FROM_GIT_PATH}" STREQUAL "")
    set(PICOTOOL_FETCH_FROM_GIT_PATH "${CMAKE_CURRENT_LIST_DIR}/build-deps" CACHE PATH "Shared Pico SDK picotool cache")
endif()
if(NOT PICO_SDK_PATH AND DEFINED ENV{PICO_SDK_PATH})
    set(PICO_SDK_PATH "$ENV{PICO_SDK_PATH}")
endif()
if(NOT EXISTS "${PICO_SDK_PATH}/external/pico_sdk_import.cmake")
    message(FATAL_ERROR "Set PICO_SDK_PATH to a Pico SDK checkout with TinyUSB initialized")
endif()
include("${PICO_SDK_PATH}/external/pico_sdk_import.cmake")
project(cortex_probe VERSION 0.1.0 LANGUAGES C CXX ASM)
set(CMAKE_C_STANDARD 11)
set(CMAKE_C_STANDARD_REQUIRED ON)
set(probe_flash_layout_path "${CMAKE_CURRENT_LIST_DIR}/boards/rp2350-flash-layout.json")
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${probe_flash_layout_path}")
file(READ "${probe_flash_layout_path}" probe_flash_layout)
string(JSON probe_flash_base GET "${probe_flash_layout}" flashBase)
string(JSON probe_application_end GET "${probe_flash_layout}" applicationEnd)
string(JSON probe_bench_banks_begin GET "${probe_flash_layout}" benchBanksBegin)
string(JSON probe_legacy_store_begin GET "${probe_flash_layout}" legacyStoreBegin)
string(JSON probe_module_end GET "${probe_flash_layout}" moduleEnd)
string(JSON probe_erase_bytes GET "${probe_flash_layout}" eraseBytes)
math(EXPR probe_owner_bytes "${probe_bench_banks_begin} - ${probe_application_end}")
math(EXPR probe_bench_bytes "${probe_legacy_store_begin} - ${probe_bench_banks_begin}")
math(EXPR probe_legacy_bytes "${probe_module_end} - ${probe_legacy_store_begin}")
math(EXPR probe_application_alignment "(${probe_application_end} - ${probe_flash_base}) % ${probe_erase_bytes}")
if(NOT probe_owner_bytes EQUAL probe_erase_bytes OR NOT probe_bench_bytes EQUAL 1179648 OR
    NOT probe_legacy_bytes EQUAL 16384 OR NOT probe_application_alignment EQUAL 0)
    message(FATAL_ERROR "Invalid application, bench, or legacy store flash layout")
endif()
math(EXPR PICO_FLASH_SIZE_BYTES "${probe_application_end} - ${probe_flash_base}")
pico_sdk_init()

set(PROBE_USB_VID 0x1209 CACHE STRING "USB VID (default: pid.codes development test pair)")
set(PROBE_USB_PID 0x0001 CACHE STRING "USB PID (default: pid.codes development test pair)")
set(PROBE_BUILD_ID local CACHE STRING "Build identity returned by Master INFO")
option(PROBE_SYSTEM_WATCHDOG "Enable experimental progress watchdog and passive recovery" OFF)
option(PROBE_HIL_EXPERIMENTAL "Enable unqualified real-time HIL commands" OFF)
set(PROBE_MACRO_STORE_SERIAL "" CACHE STRING "Physical board serial for an experimental macro store build; empty disables it")
set(PROBE_BENCH_STORE_SERIAL "" CACHE STRING "Physical board serial for an experimental bench store build; empty disables it")
set(PROBE_PROFILE blackpill-standalone CACHE STRING "Hardware safety profile")
set_property(CACHE PROBE_PROFILE PROPERTY STRINGS blackpill-standalone blackpill-bluepill-profile-a blackpill-connected)
if(NOT PROBE_PROFILE MATCHES "^(blackpill-standalone|blackpill-bluepill-profile-a|blackpill-connected)$")
    message(FATAL_ERROR "Unsupported PROBE_PROFILE")
endif()
if(NOT PROBE_PROFILE STREQUAL "blackpill-standalone")
    set(PROBE_PROFILE_CONNECTED 1)
else()
    set(PROBE_PROFILE_CONNECTED 0)
endif()
if(PROBE_PROFILE STREQUAL "blackpill-connected")
    set(PROBE_RUNTIME_PINOUT 1)
else()
    set(PROBE_RUNTIME_PINOUT 0)
endif()
if(PROBE_HIL_EXPERIMENTAL AND NOT PROBE_RUNTIME_PINOUT)
    message(FATAL_ERROR "Experimental HIL requires the blackpill-connected runtime pinout profile")
endif()
set(PROBE_CAPTURE_WORDS 4096 CACHE STRING "Finite capture buffer size in 32-bit words")
if(NOT PROBE_CAPTURE_WORDS MATCHES "^[1-9][0-9]*$" OR PROBE_CAPTURE_WORDS LESS 4096 OR PROBE_CAPTURE_WORDS GREATER 32768)
    message(FATAL_ERROR "PROBE_CAPTURE_WORDS must be 4096-32768")
endif()
if(NOT PROBE_BUILD_ID MATCHES "^[a-zA-Z0-9._-]+$" OR PROBE_BUILD_ID MATCHES "^.{65}")
    message(FATAL_ERROR "Invalid PROBE_BUILD_ID")
endif()
foreach(control BUTTON LED1 LED2)
    set(PROBE_${control}_ACTIVE -1 CACHE STRING "${control} active level: -1 disabled, 0 low, 1 high")
    if(NOT PROBE_${control}_ACTIVE MATCHES "^(-1|0|1)$")
        message(FATAL_ERROR "Invalid active level for ${control}")
    endif()
endforeach()

add_executable(cortex_probe firmware/main.c firmware/board/onboard.c firmware/board/gpio_lease.c firmware/board/profile_a_input.c firmware/swd/receiver_policy.c
               firmware/usb/descriptors.c firmware/usb/dap.c firmware/protocol/wire.c
               firmware/protocol/dispatch.c firmware/resource/manager.c firmware/safety/session.c
               firmware/scheduler/timing.c firmware/diagnostics/internal.c firmware/analyzer/capture.c
               firmware/resource/pio_dma.c firmware/macro/module.c firmware/macro/runtime.c
               firmware/scheduler/io_pulse.c firmware/scheduler/edge_capture.c)
if(PROBE_PROFILE_CONNECTED)
    target_sources(cortex_probe PRIVATE firmware/swd/master.c
                   firmware/swd/rp2350_pio.c firmware/swd/transfer.c firmware/swd/controller.c firmware/jtag/sequence.c
                   firmware/analyzer/stimulus.c firmware/analyzer/cnc_run.c firmware/analyzer/cnc_plant.c)
    pico_generate_pio_header(cortex_probe ${CMAKE_CURRENT_LIST_DIR}/firmware/swd/swd_bits.pio)
    pico_generate_pio_header(cortex_probe ${CMAKE_CURRENT_LIST_DIR}/firmware/jtag/jtag_bits.pio)
endif()
configure_file(firmware/protocol/build_id.h.in generated/build_id.h @ONLY)
target_include_directories(cortex_probe PRIVATE firmware firmware/usb "${CMAKE_CURRENT_BINARY_DIR}/generated")
target_compile_definitions(cortex_probe PRIVATE PROBE_USB_VID=${PROBE_USB_VID}
    PROBE_USB_PID=${PROBE_USB_PID} PROBE_BLACKPILL=1 PROBE_BUTTON_ACTIVE=${PROBE_BUTTON_ACTIVE}
    PROBE_LED1_ACTIVE=${PROBE_LED1_ACTIVE} PROBE_LED2_ACTIVE=${PROBE_LED2_ACTIVE}
    PROBE_CAPTURE_WORDS=${PROBE_CAPTURE_WORDS} PROBE_PROFILE_CONNECTED=${PROBE_PROFILE_CONNECTED}
    PROBE_RUNTIME_PINOUT=${PROBE_RUNTIME_PINOUT}
    PROBE_PROFILE_NAME="${PROBE_PROFILE}" PROBE_SYSTEM_WATCHDOG=$<BOOL:${PROBE_SYSTEM_WATCHDOG}>
    PROBE_HIL_EXPERIMENTAL=$<BOOL:${PROBE_HIL_EXPERIMENTAL}>)
if(PROBE_HIL_EXPERIMENTAL)
    target_sources(cortex_probe PRIVATE firmware/hil/rp2350.c firmware/hil/module_runtime.c firmware/hil/devices.c firmware/hil/stream.c)
    pico_generate_pio_header(cortex_probe ${CMAKE_CURRENT_LIST_DIR}/firmware/hil/stream.pio)
endif()
target_link_libraries(cortex_probe PRIVATE pico_stdlib pico_bootrom pico_unique_id tinyusb_device
    pico_multicore hardware_dma hardware_pio hardware_pwm hardware_spi hardware_i2c)
if(NOT PROBE_MACRO_STORE_SERIAL STREQUAL "")
    string(LENGTH "${PROBE_MACRO_STORE_SERIAL}" probe_serial_length)
    if(NOT PICO_BOARD STREQUAL "cortex_probe_blackpill" OR PROBE_SYSTEM_WATCHDOG OR
        NOT probe_serial_length EQUAL 16 OR NOT PROBE_MACRO_STORE_SERIAL MATCHES "^[0-9A-Fa-f]+$")
        message(FATAL_ERROR "The experimental macro store requires a Blackpill serial and the system watchdog disabled")
    endif()
    string(TOUPPER "${PROBE_MACRO_STORE_SERIAL}" probe_store_serial)
    target_sources(cortex_probe PRIVATE firmware/macro/store.c firmware/board/macro_flash.c)
    target_compile_definitions(cortex_probe PRIVATE PROBE_MACRO_PERSISTENCE=1
        PROBE_MACRO_STORE_SERIAL="${probe_store_serial}" PROBE_FLASH_BASE=${probe_flash_base}
        PROBE_LEGACY_STORE_BEGIN=${probe_legacy_store_begin} PROBE_MODULE_END=${probe_module_end}
        PROBE_FLASH_ERASE_BYTES=${probe_erase_bytes})
    target_link_libraries(cortex_probe PRIVATE pico_flash hardware_flash)
endif()
if(NOT PROBE_BENCH_STORE_SERIAL STREQUAL "")
    string(LENGTH "${PROBE_BENCH_STORE_SERIAL}" probe_bench_serial_length)
    if(NOT PICO_BOARD STREQUAL "cortex_probe_blackpill" OR PROBE_SYSTEM_WATCHDOG OR
        NOT probe_bench_serial_length EQUAL 16 OR NOT PROBE_BENCH_STORE_SERIAL MATCHES "^[0-9A-Fa-f]+$")
        message(FATAL_ERROR "The experimental bench store requires a Blackpill serial and the system watchdog disabled")
    endif()
    string(TOUPPER "${PROBE_BENCH_STORE_SERIAL}" probe_bench_serial)
    target_sources(cortex_probe PRIVATE firmware/bench/store.c firmware/bench/ownership.c firmware/board/bench_flash.c)
    target_compile_definitions(cortex_probe PRIVATE PROBE_BENCH_PERSISTENCE=1
        PROBE_BENCH_STORE_SERIAL="${probe_bench_serial}" PROBE_FLASH_BASE=${probe_flash_base}
        PROBE_APPLICATION_END=${probe_application_end} PROBE_BENCH_BANKS_BEGIN=${probe_bench_banks_begin}
        PROBE_LEGACY_STORE_BEGIN=${probe_legacy_store_begin} PROBE_FLASH_ERASE_BYTES=${probe_erase_bytes})
    target_link_libraries(cortex_probe PRIVATE pico_flash hardware_flash)
endif()
pico_generate_pio_header(cortex_probe ${CMAKE_CURRENT_LIST_DIR}/firmware/scheduler/io_pulse.pio)
pico_generate_pio_header(cortex_probe ${CMAKE_CURRENT_LIST_DIR}/firmware/scheduler/io_edges.pio)
if(PROBE_PROFILE_CONNECTED)
    target_sources(cortex_probe PRIVATE firmware/scheduler/timed_io.c firmware/scheduler/motion_session.c
        firmware/scheduler/motion_routes.c firmware/scheduler/motion_rp2350.c)
    pico_generate_pio_header(cortex_probe ${CMAKE_CURRENT_LIST_DIR}/firmware/scheduler/motion_sample.pio)
endif()
target_compile_options(cortex_probe PRIVATE -Wall -Wextra)
set_property(TARGET cortex_probe APPEND PROPERTY LINK_DEPENDS "${CMAKE_BINARY_DIR}/pico_flash_region.ld")
pico_enable_stdio_usb(cortex_probe 0)
pico_enable_stdio_uart(cortex_probe 0)
pico_add_extra_outputs(cortex_probe)

add_library(probe_swd_compilecheck OBJECT EXCLUDE_FROM_ALL firmware/swd/transfer.c firmware/swd/controller.c)
target_include_directories(probe_swd_compilecheck PRIVATE $<TARGET_PROPERTY:cortex_probe,INCLUDE_DIRECTORIES>)
target_compile_definitions(probe_swd_compilecheck PRIVATE $<TARGET_PROPERTY:cortex_probe,COMPILE_DEFINITIONS>)
target_compile_options(probe_swd_compilecheck PRIVATE -Wall -Wextra -Werror)

add_library(probe_hil_compilecheck OBJECT EXCLUDE_FROM_ALL firmware/hil/rp2350.c)
target_include_directories(probe_hil_compilecheck PRIVATE $<TARGET_PROPERTY:cortex_probe,INCLUDE_DIRECTORIES>)
target_compile_definitions(probe_hil_compilecheck PRIVATE $<TARGET_PROPERTY:cortex_probe,COMPILE_DEFINITIONS>)
target_compile_options(probe_hil_compilecheck PRIVATE -Wall -Wextra -Werror)

add_executable(probe_hil_loopback EXCLUDE_FROM_ALL tests/hardware/hil_loopback.c
               firmware/hil/rp2350.c firmware/board/onboard.c firmware/board/gpio_lease.c
               firmware/resource/manager.c firmware/safety/session.c)
target_include_directories(probe_hil_loopback PRIVATE firmware)
target_compile_definitions(probe_hil_loopback PRIVATE PROBE_BUTTON_ACTIVE=${PROBE_BUTTON_ACTIVE}
    PROBE_LED1_ACTIVE=${PROBE_LED1_ACTIVE} PROBE_LED2_ACTIVE=${PROBE_LED2_ACTIVE})
target_compile_options(probe_hil_loopback PRIVATE -Wall -Wextra -Werror)
target_link_libraries(probe_hil_loopback PRIVATE pico_stdlib pico_stdio_usb hardware_watchdog)
pico_enable_stdio_usb(probe_hil_loopback 1)
pico_enable_stdio_uart(probe_hil_loopback 0)
pico_set_binary_type(probe_hil_loopback no_flash)
pico_add_extra_outputs(probe_hil_loopback)