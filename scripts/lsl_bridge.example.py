#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Reference LSL -> JSONL adapter for scripts/bci3-bridge.ts.

This is an example, not tested against hardware. It requires:
    pip install pylsl

It opens no socket. Pipe stdout into the bridge, which authenticates the app:
    python scripts/lsl_bridge.example.py --type HR --kind heart_rate \
      | pnpm bci:bridge --rate 1 --origin unknown

Only derived samples may be sent. Mapping the first LSL channel to `--kind` is
the operator's responsibility. Stop the stream with Ctrl-C.
"""
import argparse
import json
import sys
import time

from pylsl import StreamInlet, resolve_byprop


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--type", default="HR", help="LSL stream type")
    parser.add_argument("--kind", default="heart_rate", help="Tacitweave signal kind")
    parser.add_argument("--source-id", default="lsl-bridge")
    args = parser.parse_args()

    streams = resolve_byprop("type", args.type, timeout=5.0)
    if not streams:
        raise SystemExit(f"no LSL stream of type {args.type!r}")
    inlet = StreamInlet(streams[0])
    print(f"LSL nominal rate: {inlet.info().nominal_srate()} Hz (pass it to the bridge as --rate)", file=sys.stderr)
    started = time.monotonic()
    try:
        while True:
            sample, _timestamp = inlet.pull_sample(timeout=1.0)
            if sample is None:
                continue
            print(json.dumps({
                "type": "samples",
                "sourceId": args.source_id,
                "samples": [{
                    "kind": args.kind,
                    "value": float(sample[0]),
                    "tMs": int((time.monotonic() - started) * 1000),
                }],
            }), flush=True)
    except KeyboardInterrupt:
        print("LSL adapter stopped", file=sys.stderr)


if __name__ == "__main__":
    main()
