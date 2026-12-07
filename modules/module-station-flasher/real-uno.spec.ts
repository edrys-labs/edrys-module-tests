import { Frame, expect, test } from '@playwright/test'
import { closeSessions, createClass, enterRoom, joinClass, openStation, setModules, stationRoom } from '../../lib/edrys'
import { moduleFrame, moduleUrl, serveModules } from '../../lib/modules'
import { serveCompiler } from './compiler'

/**
 * With a real Arduino Uno at this computer: the station compiles a student's
 * sketch in its browser and flashes the board, and the board's own serial
 * output comes back to the student. Chrome needs one click on "Connect board"
 * and the board picked in its list, so this runs headed and only on request:
 *
 *   REAL_UNO=1 npx playwright test modules/module-station-flasher/real-uno.spec.ts --project=chromium --headed
 *
 * The compiler comes from the local avr-gcc-wasm build; PUBLISHED_COMPILER=1 uses the published one.
 */

const MODULE = 'module-station-flasher'
const MARK = `real-uno-${Date.now() % 100000}`
const SKETCH = `// counts and blinks
int n = 0;
void setup() { Serial.begin(9600); pinMode(LED_BUILTIN, OUTPUT); }
void loop() { report(n++); digitalWrite(LED_BUILTIN, n & 1); delay(250); }
void report(int i) { Serial.print("${MARK} "); Serial.println(i); }
`

const text = (frame: Frame): Promise<string> =>
  frame.evaluate(() => {
    const buffer = (window as any).term.buffer.active
    const out: string[] = []
    for (let i = 0; i < buffer.length; i++) out.push(buffer.getLine(i).translateToString(true))
    return out.join('\n')
  })

test.skip(!process.env.REAL_UNO, 'needs a real Uno and a click: REAL_UNO=1 … --headed')

test('a real Uno: compiled in the browser, flashed, and its serial output reaches the student', async ({ browser }) => {
  test.setTimeout(10 * 60_000)
  const { teacher, classUrl } = await createClass(browser, async (context) => {
    await serveModules(context)
    if (!process.env.PUBLISHED_COMPILER) await serveCompiler(context)
  })
  // Web Serial needs a secure context: the module from the test's https origin
  await setModules(teacher, [{ url: moduleUrl(MODULE, '', { secure: true }), stationConfig: { board: 'Arduino Uno' } }])
  const station = await openStation(teacher, classUrl)
  const room = await stationRoom(station)
  const student = await joinClass(browser, classUrl, serveModules)
  await enterRoom(student, room)
  try {
    const st = await moduleFrame(station, MODULE)
    const stu = await moduleFrame(student, MODULE)
    await expect.poll(() => text(st), { timeout: 120_000 }).toMatch(/Compiler ready/)

    console.log('>>> In the station window: click "Connect board" and choose the Arduino Uno.')
    await expect(st.locator('#badge')).toHaveText(/^Running · Arduino Uno/, { timeout: 5 * 60_000 })

    const started = Date.now()
    await stu.evaluate((code) => (window as any).Edrys.sendMessage('execute', code), SKETCH)
    await expect(stu.locator('#badge')).toHaveText(/Flashing your code/, { timeout: 60_000 })
    const flashing = Date.now()
    await expect(stu.locator('#badge')).toHaveText(/^Running · Arduino Uno/, { timeout: 60_000 })
    const done = Date.now()
    // the board's own output, sent by the station to the room
    await expect.poll(() => text(stu), { timeout: 20_000 }).toMatch(new RegExp(`${MARK} \\d+`))
    console.log(`compile ${((flashing - started) / 1000).toFixed(1)} s, flash ${((done - flashing) / 1000).toFixed(1)} s`)
    console.log((await text(stu)).split('\n').filter((l) => l.trim()).slice(-6).join('\n'))
    await station.page.waitForTimeout(5000)
  } finally {
    await closeSessions(teacher, student)
  }
})
