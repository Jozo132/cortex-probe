function(require_archive_file name expected)
    set(path "${ARCHIVE_DIR}/${name}")
    if(NOT EXISTS "${path}" OR IS_DIRECTORY "${path}")
        message(FATAL_ERROR "Missing original archive artifact: ${path}")
    endif()
    file(SHA256 "${path}" actual)
    if(NOT actual STREQUAL expected)
        message(FATAL_ERROR "Archive hash mismatch for ${name}: expected ${expected}, got ${actual}")
    endif()
endfunction()

require_archive_file(cortex_probe.elf eed9dd1fdab0a02ce49384b5c7a837c5a970eede19887ce9af6c3a0ffb9c02ee)
require_archive_file(cortex_probe.uf2 07fd1eb21bc06525d44540827251ef8f61cefccbaf3ff59b53fe13159e585557)
require_archive_file(cortex_probe.elf.map 29fbe901be5a1d6ecd97cec01cf31628f4a26c964b04bfaccd9f9f64e8b9fa24)
require_archive_file(CMakeCache.txt dcf9fb2066af4a48fb312944bb2b54650238774d253115680ab8dd8c5b889978)
require_archive_file(pico_flash_region.ld 53c0a85e900be117ac03c4804c13cdc156480bfbab8e401bbe7f7bef6b14ad84)
require_archive_file(sdk-revision.txt 125d5c9cc4bac0234aa346c14975d7ec68b065b028864f4bdb2795d9be0c1ea5)
require_archive_file(sdk-submodules.txt 45689e443b15b2ea18f76f082aa2c8c7be53e830846b85d0f95c2b222a4446e0)
require_archive_file(probe-revision.txt 7db89769625d7ad4c597b3483fc016cb179d1b08613c323084bdd9e846035648)
require_archive_file(source.diff 9addb1e4d4144240df6f11187844e955c2578f66a1338c8e7fcc17c6c51dd6a3)

execute_process(COMMAND "${EMU_TEST}" "${ARCHIVE_DIR}/cortex_probe.elf" "${ARCHIVE_DIR}/cortex_probe.uf2"
                RESULT_VARIABLE status)
if(NOT status STREQUAL "0")
    message(FATAL_ERROR "Archived Cortex-probe image import failed: ${status}")
endif()

if(DEFINED STREAM_ROM_BIN OR DEFINED STREAM_ROM_ELF OR DEFINED STREAM_CORRECTED_ELF)
    if(NOT EXISTS "${STREAM_ROM_BIN}" OR NOT EXISTS "${STREAM_ROM_ELF}")
        message(FATAL_ERROR "Streaming execution requires local STREAM_ROM_BIN and STREAM_ROM_ELF inputs")
    endif()
    find_program(stream_node node REQUIRED)
    set(root "${CMAKE_CURRENT_LIST_DIR}/..")
    set(runner "${root}/tools/cortex-emu/scripts/run-rp2350.js")
    if(NOT DEFINED STREAM_MASTER_SDK)
        set(STREAM_MASTER_SDK "${root}/host/src")
    endif()

    execute_process(COMMAND "${CMAKE_COMMAND}" -E env RP2350_USB_HOST=1 RP2350_STREAM_CHECK=1
                    "RP2350_MASTER_SDK=${STREAM_MASTER_SDK}" "${stream_node}" "${runner}"
                    "${ARCHIVE_DIR}/cortex_probe.elf" 10000000 "${STREAM_ROM_BIN}" "${STREAM_ROM_ELF}"
                    RESULT_VARIABLE status OUTPUT_VARIABLE output ERROR_VARIABLE diagnostics)
    if(NOT status STREQUAL "1" OR NOT output MATCHES "Master INFO: [^\n]*128b8bd9ebc37234b083d41e" OR
       NOT diagnostics MATCHES "read first stream block: Master command 0x622 endpoint 0x82: core=0 PC=0x10001dac \\(probe_put32[^\n]*stop=2 address=0x20082000 width=4 value=0x00000000")
        message(FATAL_ERROR "Archived streaming failure changed (${status}):\n${output}\n${diagnostics}")
    endif()
    message(STATUS "Unchanged archive reproduced the expected first-block serializer fault")

    if(DEFINED STREAM_CORRECTED_ELF)
        execute_process(COMMAND "${CMAKE_COMMAND}" -E env RP2350_USB_HOST=1 RP2350_STREAM_CHECK=stress
                        "RP2350_MASTER_SDK=${STREAM_MASTER_SDK}" "${stream_node}" "${runner}"
                        "${STREAM_CORRECTED_ELF}" 120000000 "${STREAM_ROM_BIN}" "${STREAM_ROM_ELF}"
                        RESULT_VARIABLE status OUTPUT_VARIABLE output ERROR_VARIABLE diagnostics)
        if(NOT status STREQUAL "0" OR NOT output MATCHES "Master stream stress: 7 ordered blocks")
            message(FATAL_ERROR "Corrected firmware streaming check failed (${status}):\n${output}\n${diagnostics}")
        endif()
        message(STATUS "Corrected firmware passed ordered streaming, USB stalls, and restart")
    endif()
endif()