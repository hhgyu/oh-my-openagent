// Preloaded into every Bun process started with the engine's options; it acts in one. A cold start warms the new
// runtime snapshot in a child that runs senpi's CLI directly, not through engine-boot.js, with the engine's own options.
// Unmarked, that CLI would re-run itself once more, and senpi's time limit would kill only the process in between.
import { basename } from "node:path"
import { markEngineProcess } from "./engine-isolation.js"

if (process.env.SENPI_RUNTIME_PREPARE_CHILD === "1" && basename(process.argv[1] ?? "") === "cli.js") markEngineProcess()
