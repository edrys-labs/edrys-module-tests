import { BrowserContext } from '@playwright/test'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { MODULES_DIR, servePublished } from '../../lib/modules'

/** Where module-station-flasher loads the compiler from by default (its COMPILER_URL without compiler.js). */
export const PUBLISHED_COMPILER = 'https://edrys-labs.github.io/avr-gcc-wasm/v1/'

/** A local avr-gcc-wasm build (./build-all.sh there), next to the modules folder unless AVR_GCC_WASM_DIST says otherwise. */
export const COMPILER_DIST = resolve(process.env.AVR_GCC_WASM_DIST || join(MODULES_DIR, '..', 'avr-gcc-wasm', 'build', 'dist'))

/** Context hook for the station's browser: answer the published compiler URL from the local build. */
export async function serveCompiler(context: BrowserContext) {
  if (!existsSync(join(COMPILER_DIST, 'compiler.js'))) {
    throw new Error(`no avr-gcc-wasm build in ${COMPILER_DIST}: run ./build-all.sh there or set AVR_GCC_WASM_DIST`)
  }
  await servePublished(context, PUBLISHED_COMPILER, COMPILER_DIST)
}
