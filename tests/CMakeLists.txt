cmake_minimum_required(VERSION 3.20)
project(cortex_probe_native LANGUAGES C)
enable_testing()
set(CMAKE_C_STANDARD 99)
set(CMAKE_C_EXTENSIONS OFF)
set(CMAKE_C_STANDARD_REQUIRED ON)
add_executable(probe_tests test_core.c ../firmware/swd/transfer.c ../firmware/swd/controller.c ../firmware/protocol/wire.c
			   ../firmware/protocol/dispatch.c ../firmware/resource/manager.c
			   ../firmware/safety/session.c ../firmware/usb/dap.c ../firmware/scheduler/timing.c)
target_include_directories(probe_tests PRIVATE ../firmware)
target_compile_options(probe_tests PRIVATE -Wall -Wextra -Werror -pedantic -UNDEBUG)
add_test(NAME probe_core COMMAND probe_tests)
add_executable(probe_connected_tests test_core.c ../firmware/swd/transfer.c ../firmware/swd/controller.c ../firmware/protocol/wire.c
			   ../firmware/protocol/dispatch.c ../firmware/resource/manager.c
			   ../firmware/safety/session.c ../firmware/usb/dap.c ../firmware/scheduler/timing.c)
target_include_directories(probe_connected_tests PRIVATE ../firmware)
target_compile_definitions(probe_connected_tests PRIVATE PROBE_PROFILE_CONNECTED=1 PROBE_PROFILE_NAME="blackpill-bluepill-profile-a")
target_compile_options(probe_connected_tests PRIVATE -Wall -Wextra -Werror -pedantic -UNDEBUG)
add_test(NAME probe_connected_core COMMAND probe_connected_tests)
add_executable(probe_board_tests test_onboard.c ../firmware/board/onboard.c)
target_include_directories(probe_board_tests PRIVATE mocks ../firmware)
target_compile_definitions(probe_board_tests PRIVATE PROBE_BUTTON_PIN=23 PROBE_LED1_PIN=24 PROBE_LED2_PIN=25
								PROBE_BUTTON_ACTIVE=-1 PROBE_LED1_ACTIVE=-1 PROBE_LED2_ACTIVE=-1)
target_compile_options(probe_board_tests PRIVATE -Wall -Wextra -Werror -pedantic -UNDEBUG)
add_test(NAME probe_board_release COMMAND probe_board_tests)