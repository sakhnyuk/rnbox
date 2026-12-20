cmake_minimum_required(VERSION 3.13)
project(appmodules)
include(${REACT_ANDROID_DIR}/cmake-utils/ReactNative-application.cmake)

# RNGP skips missing codegen directories with a warning. Report the actual
# targets after configuration, including OBJECT libraries linked into appmodules.
set(report "${PROJECT_BUILD_DIR}/rnbox/${ANDROID_ABI}.txt")
file(WRITE "${report}" "")
foreach(lib IN LISTS AUTOLINKED_LIBRARIES)
    get_target_property(kind ${lib} TYPE)
    get_target_property(source ${lib} SOURCE_DIR)
    file(APPEND "${report}" "${lib}\t${kind}\t${source}\n")
endforeach()
