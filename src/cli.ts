#!/usr/bin/env node
import process from "node:process"
import { runCli } from "./cli-app.js"

process.exit(await runCli(process.argv))
