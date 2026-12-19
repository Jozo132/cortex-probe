cmake_minimum_required(VERSION 3.20)
project(cortex_probe_native LANGUAGES C)
enable_testing()
set(CMAKE_C_STANDARD 99)
set(CMAKE_C_EXTENSIONS OFF)
set(CMAKE_C_STANDARD_REQUIRED ON)
if(MSVC)
	set(CMAKE_C_STANDARD 11)
	set(PROBE_TEST_OPTIONS /W4 /UNDEBUG)
else()
	set(PROBE_TEST_OPTIONS -Wall -Wextra -Werror -pedantic -UNDEBUG)
endif()
add_executable(probe_tests test_core.c ../firmware/swd/transfer.c ../firmware/swd/controller.c ../firmware/protocol/wire.c
						   ../firmware/protocol/dispatch.c ../firmware/resource/manager.c ../firmware/board/gpio_lease.c
			   ../firmware/safety/session.c ../firmware/usb/dap.c ../firmware/scheduler/timing.c)
target_include_directories(probe_tests PRIVATE ../firmware)
target_compile_options(probe_tests PRIVATE ${PROBE_TEST_OPTIONS})
add_test(NAME probe_core COMMAND probe_tests)
add_executable(probe_connected_tests test_core.c ../firmware/swd/transfer.c ../firmware/swd/controller.c ../firmware/protocol/wire.c
						   ../firmware/protocol/dispatch.c ../firmware/resource/manager.c ../firmware/board/gpio_lease.c
			   ../firmware/safety/session.c ../firmware/usb/dap.c ../firmware/scheduler/timing.c)
target_include_directories(probe_connected_tests PRIVATE ../firmware)
target_compile_definitions(probe_connected_tests PRIVATE PROBE_PROFILE_CONNECTED=1 PROBE_PROFILE_NAME="blackpill-bluepill-profile-a")
target_compile_options(probe_connected_tests PRIVATE ${PROBE_TEST_OPTIONS})
add_test(NAME probe_connected_core COMMAND probe_connected_tests)
add_executable(probe_capture_sim_tests test_capture_sim.c ../firmware/analyzer/capture.c
	../firmware/protocol/wire.c ../firmware/protocol/dispatch.c ../firmware/resource/manager.c
	../firmware/board/gpio_lease.c ../firmware/safety/session.c ../firmware/scheduler/timing.c)
set_target_properties(probe_capture_sim_tests PROPERTIES C_STANDARD 11)
target_include_directories(probe_capture_sim_tests PRIVATE mocks ../firmware)
target_compile_definitions(probe_capture_sim_tests PRIVATE PROBE_CAPTURE_WORDS=4096 PROBE_PROFILE_CONNECTED=1 PROBE_RUNTIME_PINOUT=1
	PROBE_PROFILE_NAME="blackpill-bluepill-profile-a")
target_compile_options(probe_capture_sim_tests PRIVATE ${PROBE_TEST_OPTIONS})
add_test(NAME probe_capture_sim COMMAND probe_capture_sim_tests)
add_executable(probe_macro_tests test_macro.c ../firmware/macro/module.c ../firmware/macro/runtime.c ../firmware/hil/module_runtime.c
			   ../firmware/macro/store.c ../firmware/bench/store.c ../firmware/protocol/wire.c ../firmware/protocol/dispatch.c
			   ../firmware/resource/manager.c ../firmware/board/gpio_lease.c ../firmware/safety/session.c
			   ../firmware/scheduler/timing.c)
set_target_properties(probe_macro_tests PROPERTIES C_STANDARD 11)
target_include_directories(probe_macro_tests PRIVATE ../firmware)
target_compile_definitions(probe_macro_tests PRIVATE PROBE_MACRO_NATIVE_TEST=1 PROBE_MACRO_PERSISTENCE=1 PROBE_BENCH_PERSISTENCE=1 PROBE_HIL_EXPERIMENTAL=1)
target_compile_options(probe_macro_tests PRIVATE ${PROBE_TEST_OPTIONS})
add_test(NAME probe_macro COMMAND probe_macro_tests)
add_executable(probe_macro_store_tests test_macro_store.c ../firmware/macro/store.c ../firmware/protocol/wire.c)
target_include_directories(probe_macro_store_tests PRIVATE ../firmware)
target_compile_options(probe_macro_store_tests PRIVATE ${PROBE_TEST_OPTIONS})
add_test(NAME probe_macro_store COMMAND probe_macro_store_tests)
add_executable(probe_bench_store_tests test_bench_store.c ../firmware/bench/store.c ../firmware/bench/ownership.c ../firmware/protocol/wire.c)
target_include_directories(probe_bench_store_tests PRIVATE ../firmware)
target_compile_options(probe_bench_store_tests PRIVATE ${PROBE_TEST_OPTIONS})
add_test(NAME probe_bench_store COMMAND probe_bench_store_tests)
add_executable(probe_edge_capture_tests test_edge_capture.c ../firmware/scheduler/edge_capture.c
			   ../firmware/scheduler/io_pulse.c ../firmware/resource/manager.c ../firmware/safety/session.c)
target_include_directories(probe_edge_capture_tests PRIVATE mocks ../firmware)
target_compile_options(probe_edge_capture_tests PRIVATE ${PROBE_TEST_OPTIONS})
add_test(NAME probe_edge_capture COMMAND probe_edge_capture_tests)
if(CMAKE_SYSTEM_NAME STREQUAL "Linux")
	add_executable(probe_bench_flash_tests test_bench_flash.c ../firmware/bench/store.c ../firmware/bench/ownership.c
				   ../firmware/board/bench_flash.c ../firmware/board/fixture_flash.c ../firmware/protocol/wire.c)
	target_include_directories(probe_bench_flash_tests PRIVATE mocks ../firmware)
	target_compile_definitions(probe_bench_flash_tests PRIVATE PROBE_FLASH_BASE=0x10000000
		PROBE_POLICY_BEGIN=0x100d9000 PROBE_APPLICATION_END=0x100db000
		PROBE_BENCH_BANKS_BEGIN=0x100dc000 PROBE_LEGACY_STORE_BEGIN=0x101fc000
		PROBE_FLASH_ERASE_BYTES=4096 PICO_FLASH_SIZE_BYTES=2097152 PROBE_BENCH_STORE_SERIAL="0123456789ABCDEF")
	target_compile_options(probe_bench_flash_tests PRIVATE ${PROBE_TEST_OPTIONS})
	add_test(NAME probe_bench_flash COMMAND probe_bench_flash_tests)
endif()
add_executable(probe_motion_session_tests test_motion_session.c ../firmware/scheduler/motion_session.c
			   ../firmware/scheduler/motion_routes.c)
target_include_directories(probe_motion_session_tests PRIVATE ../firmware)
target_compile_options(probe_motion_session_tests PRIVATE ${PROBE_TEST_OPTIONS})
add_test(NAME probe_motion_session COMMAND probe_motion_session_tests)
add_test(NAME probe_motion_session_held_out COMMAND probe_motion_session_tests 2917185653)
add_executable(probe_motion_master_tests test_motion_master.c ../firmware/scheduler/motion_rp2350.c
	../firmware/scheduler/motion_routes.c ../firmware/scheduler/motion_session.c ../firmware/scheduler/timing.c
	../firmware/protocol/wire.c ../firmware/protocol/dispatch.c ../firmware/resource/manager.c
	../firmware/board/gpio_lease.c ../firmware/safety/session.c)
target_include_directories(probe_motion_master_tests PRIVATE mocks ../firmware)
target_compile_definitions(probe_motion_master_tests PRIVATE PROBE_PROFILE_CONNECTED=1)
target_compile_options(probe_motion_master_tests PRIVATE ${PROBE_TEST_OPTIONS})
add_test(NAME probe_motion_master COMMAND probe_motion_master_tests)
add_executable(probe_board_tests test_onboard.c ../firmware/board/onboard.c ../firmware/board/gpio_lease.c
			   ../firmware/resource/manager.c ../firmware/safety/session.c)
target_include_directories(probe_board_tests PRIVATE mocks ../firmware)
target_compile_definitions(probe_board_tests PRIVATE PROBE_BUTTON_PIN=23 PROBE_LED1_PIN=24 PROBE_LED2_PIN=25
								PROBE_BUTTON_ACTIVE=-1 PROBE_LED1_ACTIVE=-1 PROBE_LED2_ACTIVE=-1)
target_compile_options(probe_board_tests PRIVATE ${PROBE_TEST_OPTIONS})
add_test(NAME probe_board_release COMMAND probe_board_tests)

add_executable(probe_cnc_tests test_cnc_plant.c ../firmware/analyzer/cnc_plant.c
	../targets/stm32f103c8/cnc/controller.c)
target_include_directories(probe_cnc_tests PRIVATE ../firmware/analyzer ../targets/stm32f103c8/cnc)
target_compile_options(probe_cnc_tests PRIVATE ${PROBE_TEST_OPTIONS})
add_test(NAME probe_cnc_offline COMMAND probe_cnc_tests)
add_test(NAME probe_cnc_queue_stress COMMAND probe_cnc_tests stress)

add_executable(probe_gpio_lease_tests test_gpio_lease.c ../firmware/board/gpio_lease.c ../firmware/board/profile_a_input.c
	../firmware/resource/manager.c ../firmware/safety/session.c ../firmware/scheduler/io_pulse.c)
target_include_directories(probe_gpio_lease_tests PRIVATE ../firmware)
target_compile_options(probe_gpio_lease_tests PRIVATE ${PROBE_TEST_OPTIONS})
add_test(NAME probe_gpio_lease COMMAND probe_gpio_lease_tests)

add_executable(probe_hil_rp2350_tests test_hil_rp2350.c ../firmware/hil/rp2350.c ../firmware/protocol/wire.c
	../firmware/macro/runtime.c ../firmware/hil/module_runtime.c ../firmware/macro/module.c ../firmware/board/gpio_lease.c
	../firmware/resource/manager.c ../firmware/safety/session.c)
set_target_properties(probe_hil_rp2350_tests PROPERTIES C_STANDARD 11)
target_include_directories(probe_hil_rp2350_tests PRIVATE mocks ../firmware)
target_compile_definitions(probe_hil_rp2350_tests PRIVATE PROBE_HIL_EXPERIMENTAL=1 PROBE_MACRO_NATIVE_TEST=1)
target_compile_options(probe_hil_rp2350_tests PRIVATE ${PROBE_TEST_OPTIONS})
add_test(NAME probe_hil_rp2350 COMMAND probe_hil_rp2350_tests)

add_executable(probe_receiver_policy_tests test_receiver_policy.c ../firmware/swd/receiver_policy.c ../firmware/protocol/wire.c)
target_include_directories(probe_receiver_policy_tests PRIVATE ../firmware)
target_compile_options(probe_receiver_policy_tests PRIVATE ${PROBE_TEST_OPTIONS})
add_test(NAME probe_receiver_policy COMMAND probe_receiver_policy_tests)

add_executable(probe_swd_gpio_tests test_swd_gpio.c ../firmware/swd/master.c ../firmware/swd/receiver_policy.c ../firmware/swd/controller.c ../firmware/swd/transfer.c ../firmware/resource/manager.c ../firmware/safety/session.c ../firmware/protocol/wire.c ../firmware/usb/dap.c ../firmware/board/profile_a_input.c ../firmware/jtag/sequence.c)
add_executable(probe_jtag_sequence_tests test_jtag_sequence.c ../firmware/jtag/sequence.c)
target_include_directories(probe_jtag_sequence_tests PRIVATE ../firmware)
target_compile_options(probe_jtag_sequence_tests PRIVATE ${PROBE_TEST_OPTIONS})
add_test(NAME probe_jtag_sequence COMMAND probe_jtag_sequence_tests)
target_include_directories(probe_swd_gpio_tests PRIVATE mocks ../firmware)
target_compile_options(probe_swd_gpio_tests PRIVATE ${PROBE_TEST_OPTIONS})
add_test(NAME probe_swd_gpio COMMAND probe_swd_gpio_tests)

set(PROBE_CORTEX_EMU_SOURCE "${CMAKE_CURRENT_LIST_DIR}/../tools/cortex-emu" CACHE PATH "Cortex-emu source directory")
if(NOT EXISTS "${PROBE_CORTEX_EMU_SOURCE}/CMakeLists.txt")
	message(FATAL_ERROR "Cortex-emu sources are missing. Run git submodule update --init --recursive.")
endif()
add_subdirectory("${PROBE_CORTEX_EMU_SOURCE}" cortex-emu)
if(MSVC)
	set_target_properties(cortex_emu cortex_emu_test PROPERTIES C_STANDARD 11)
endif()

set(PROBE_STREAM_ARCHIVE "" CACHE PATH "Preserved continuous-capture failure archive (optional)")
if(PROBE_STREAM_ARCHIVE)
	add_test(NAME probe_stream_archive_import COMMAND "${CMAKE_COMMAND}"
		 "-DARCHIVE_DIR=${PROBE_STREAM_ARCHIVE}" "-DEMU_TEST=$<TARGET_FILE:cortex_emu_test>"
		 -P "${CMAKE_CURRENT_LIST_DIR}/verify_stream_archive.cmake")
endif()

function(add_emulated_probe_executable name source)
	add_executable(${name}_tests "${source}")
	target_link_libraries(${name}_tests PRIVATE cortex_emu)
	target_compile_options(${name}_tests PRIVATE ${PROBE_TEST_OPTIONS})
endfunction()

function(add_emulated_probe_test name source)
	add_emulated_probe_executable(${name} "${source}")
	add_test(NAME ${name} COMMAND ${name}_tests ${ARGN})
endfunction()

add_emulated_probe_test(probe_tim2 test_tim2.c)
add_emulated_probe_test(probe_adc_f103 test_adc_f103.c)
add_emulated_probe_test(probe_cnc_emu_check check_cnc_emu.c)
target_sources(probe_cnc_emu_check_tests PRIVATE ../firmware/analyzer/cnc_plant.c
	../targets/stm32f103c8/cnc/controller.c)
target_include_directories(probe_cnc_emu_check_tests PRIVATE ../firmware/analyzer ../targets/stm32f103c8/cnc)

set(PROBE_PINOUT_OBSERVER_IMAGE "" CACHE FILEPATH "Wicro-built observer binary for optional observer test")
find_program(PROBE_NODE_EXECUTABLE node)
if(PROBE_PINOUT_OBSERVER_IMAGE OR PROBE_NODE_EXECUTABLE)
	add_emulated_probe_executable(probe_pinout_observer test_pinout_observer.c)
endif()
if(PROBE_PINOUT_OBSERVER_IMAGE)
	if(NOT EXISTS "${PROBE_PINOUT_OBSERVER_IMAGE}")
		message(FATAL_ERROR "Observer test requires a Wicro-built image")
	endif()
	add_test(NAME probe_pinout_observer COMMAND probe_pinout_observer_tests "${PROBE_PINOUT_OBSERVER_IMAGE}")
endif()
if(PROBE_NODE_EXECUTABLE)
	add_test(NAME probe_physical_alu_replay COMMAND "${PROBE_NODE_EXECUTABLE}"
		"${CMAKE_CURRENT_LIST_DIR}/../host/cli/replay-characterization.js"
		"${CMAKE_CURRENT_LIST_DIR}/../evidence/stm32f103/characterization-profile-a-20261204.json.gz"
		"$<TARGET_FILE:probe_pinout_observer_tests>")
	add_test(NAME probe_physical_profile_a_differential COMMAND "${PROBE_NODE_EXECUTABLE}"
		"${CMAKE_CURRENT_LIST_DIR}/../host/cli/replay-characterization.js"
		"${CMAKE_CURRENT_LIST_DIR}/../evidence/stm32f103/characterization-profile-a-20261204.json.gz"
		"$<TARGET_FILE:probe_pinout_observer_tests>" --verify-profile-a)
	add_test(NAME probe_physical_profile_a_adc_extension COMMAND "${PROBE_NODE_EXECUTABLE}"
		"${CMAKE_CURRENT_LIST_DIR}/../host/cli/replay-characterization.js"
		"${CMAKE_CURRENT_LIST_DIR}/../evidence/stm32f103/characterization-profile-a-adc-extension-20261204.json.gz"
		"$<TARGET_FILE:probe_pinout_observer_tests>" --verify-all)
endif()

set(PROBE_CPU_BASIC_IMAGE "" CACHE FILEPATH "Locally built Cortex-M3 SRAM instruction probe")
if(PROBE_CPU_BASIC_IMAGE)
	if(NOT EXISTS "${PROBE_CPU_BASIC_IMAGE}")
		message(FATAL_ERROR "CPU probe test requires the compiled image")
	endif()
	file(SHA256 "${PROBE_CPU_BASIC_IMAGE}" PROBE_CPU_BASIC_SHA256)
	if(NOT PROBE_CPU_BASIC_SHA256 STREQUAL "b909df9211c92a3385ebef75eb47861025781e8db0a564b85e8234afd7485f37")
		message(FATAL_ERROR "CPU probe image does not match the physical fixture")
	endif()
	add_emulated_probe_test(probe_cpu_basic test_cpu_basic.c "${PROBE_CPU_BASIC_IMAGE}")
endif()
if(CMAKE_SYSTEM_NAME STREQUAL "Linux")
	find_program(PROBE_NODE node)
	get_filename_component(PROBE_NODE_DIR "${PROBE_NODE}" DIRECTORY)
	find_path(PROBE_NODE_INCLUDE node_api.h HINTS "${PROBE_NODE_DIR}/../include/node")
	if(PROBE_NODE AND PROBE_NODE_INCLUDE)
		set_target_properties(cortex_emu PROPERTIES POSITION_INDEPENDENT_CODE ON)
		add_library(probe_module_native MODULE ../host/native/module.c)
		target_include_directories(probe_module_native PRIVATE "${PROBE_NODE_INCLUDE}")
		target_link_libraries(probe_module_native PRIVATE cortex_emu)
		set_target_properties(probe_module_native PROPERTIES PREFIX "" SUFFIX ".node")
		add_test(NAME probe_module_native COMMAND "${CMAKE_COMMAND}" -E env
			"PROBE_NATIVE_EMU=$<TARGET_FILE:probe_module_native>" "${PROBE_NODE}" --test
			"${CMAKE_CURRENT_LIST_DIR}/../host/tests/module-emu.test.js")
	endif()
endif()
