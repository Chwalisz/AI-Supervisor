# Protocol test vectors

`protocol-v1.json` lets other implementations (for example the Android app) check that they canonicalise, sign and verify `supervisor-link/v1` messages the same way.

`test-keys.json` holds **test-only** P-256 keys that signed those vectors. They protect nothing: no real device, reviewer or workspace uses them, because real keys are generated on the device (bridge `init`, app first start). Secret scanners will flag the file; that is expected. Never reuse these keys, never trust a message signed by them.
