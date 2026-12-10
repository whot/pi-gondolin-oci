#!/usr/bin/env bash
#
# Usage: pig [--verbose] [--config myconfig]
#
# Run pi in a Gondolin OCI sandbox, using the current directory name to
# identify the GONDOLIN_MOUNT_CONFIG config file to use.
#
# Options:
#    -c, --config
#        Specify the path or basename of the config file to use.
#        Configs are searched for in $XDG_CONFIG_HOME/pi-gondolin-oci,
#        the .yml suffix is not required.
#
#    -v, --verbose
#        Enable verbose debugging output

usage () {
    sed -n '/^#$/ { :a; n; /^$/q; s/^#[ ]\?//p; ba }' "${BASH_SOURCE[0]}"
}

CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/pi-gondolin-oci"

CONFIG=""

while [[ $# -gt 0 ]]; do
    case $1 in
        -c | --config)
            if [[ $# -lt 2 || -z "$2" ]]; then
                usage
                exit 2
            fi
            CONFIG="$2"
            shift 2
            ;;
        --config=*)
            CONFIG="${1#--config=}"
            shift
            ;;
        -v | --verbose)
            set -x
            shift
            ;;
        *)
            echo "pig: Unknown commandline argument $1" >&2
            exit 1
            ;;
    esac
done

if [[ -n "${CONFIG}" ]]; then
    if ! [[ -f "${CONFIG}" ]]; then
        cfg="${CONFIG_DIR}/${CONFIG}"
        if ! [[ -f "${cfg}" ]]; then
            cfg="${CONFIG_DIR}/${CONFIG}.yml"
        fi
        if [[ -f "${cfg}" ]]; then
            CONFIG="${cfg}"
        else
            echo "pig: Unable to find config '${CONFIG}'" >&2
            exit 1
        fi
    fi
else
    dir="$(basename "${PWD}")"
    cfg="${CONFIG_DIR}/${dir}.yml"
    if [[ -f "${cfg}" ]]; then
        CONFIG="${cfg}"
    fi
fi

if [[ -n "${CONFIG}" ]]; then
    CONFIG=$(realpath "${CONFIG}")
    echo "pig: using config (${CONFIG})"
    export GONDOLIN_MOUNT_CONFIG="${CONFIG}"
else
    echo "pig: no directory config found, using the default config search"
fi

export GONDOLIN_GUEST_WORKSPACE="${PWD}"
exec pi
