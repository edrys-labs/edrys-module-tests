import { Browser, BrowserContext, Frame, expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Session, closeSessions, createClass, enterRoom, joinClass, openStation, setModules, stationRoom } from '../../lib/edrys'
import { moduleFrame, moduleUrl, serveModules } from '../../lib/modules'
import { FakeArduinoOptions, arduino, installFakeArduino } from '../../lib/fake-arduino'
import { PUBLISHED_COMPILER, serveCompiler } from './compiler'

/**
 * module-avr-compiler in a real edrys-Lite: students send code (as the editor
 * module does), the station's browser compiles it with Arduino's avr-gcc as
 * wasm (no compile server) and flashes a fake Arduino over fake Web Serial.
 */

const MODULE = 'module-avr-compiler'
const SYNC = 15_000
// the first compile also downloads and compiles the toolchain
const FIRST_COMPILE = 120_000
const BLINK = '// e2e:blink\nvoid setup(){Serial.begin(9600);pinMode(13,OUTPUT);}\nvoid loop(){Serial.println("e2e:blink");digitalWrite(13,!digitalRead(13));delay(500);}\n'
// arduino-cli in edrys-compile-server's worker image, without -flto (what the browser compiler matches)
const BLINK_HEX = readFileSync(join(__dirname, 'fixtures', 'blink-nolto.hex'), 'utf8')
const SERVO = readFileSync(join(__dirname, 'fixtures', 'servo.ino'), 'utf8')
const SERVO_HEX = readFileSync(join(__dirname, 'fixtures', 'servo-nolto.hex'), 'utf8')

/** Intel HEX -> the program as a hex string from address 0 (gaps 0xff, even length). */
function programHex(hex: string) {
  const bytes: number[] = []
  let base = 0
  for (const line of hex.split(/\r?\n/)) {
    const type = line.slice(7, 9)
    const data = line.slice(9, 9 + 2 * parseInt(line.slice(1, 3), 16))
    if (type === '02') base = parseInt(data, 16) * 16
    else if (type === '04') base = parseInt(data, 16) * 65536
    else if (type === '00') {
      const address = base + parseInt(line.slice(3, 7), 16)
      for (let i = 0; i < data.length / 2; i++) bytes[address + i] = parseInt(data.slice(2 * i, 2 * i + 2), 16)
    }
  }
  if (bytes.length % 2) bytes.push(0xff)
  return Array.from(bytes, (b) => (b ?? 0xff).toString(16).padStart(2, '0')).join('')
}

const badge = (frame: Frame) => frame.locator('#badge')

function text(frame: Frame): Promise<string> {
  return frame.evaluate(() => {
    const buffer = (window as any).term.buffer.active
    const out: string[] = []
    for (let i = 0; i < buffer.length; i++) {
      const line = buffer.getLine(i)
      if (line.isWrapped && out.length) out[out.length - 1] += line.translateToString(true)
      else out.push(line.translateToString(true))
    }
    return out.join('\n')
  })
}

async function ready(s: Session): Promise<Frame> {
  const frame = await moduleFrame(s, MODULE)
  await expect(badge(frame)).not.toHaveText(/Loading/, { timeout: 30_000 })
  return frame
}

/** What the editor module does on Run. */
function upload(frame: Frame, code: string, subject = 'execute') {
  return frame.evaluate(([s, c]) => (window as any).Edrys.sendMessage(s, c), [subject, code] as const)
}

interface Setup {
  teacher: Session
  station: Session
  student: Session
}

async function setup(
  browser: Browser,
  { stationConfig = {}, board = {}, prepare }: { stationConfig?: object; board?: FakeArduinoOptions; prepare?: (context: BrowserContext) => Promise<void> } = {}
): Promise<Setup> {
  // the station runs in the teacher's browser, so the fake board goes there
  const prepareTeacher = async (context: BrowserContext) => {
    await serveModules(context)
    await serveCompiler(context)
    await installFakeArduino(context, { bootText: 'program started\n', ...board })
    await prepare?.(context)
  }
  const { teacher, classUrl } = await createClass(browser, prepareTeacher)
  await setModules(teacher, [{ url: moduleUrl(MODULE), stationConfig }])
  const station = await openStation(teacher, classUrl)
  const room = await stationRoom(station)
  const student = await joinClass(browser, classUrl, serveModules)
  await enterRoom(student, room)
  return { teacher, station, student }
}

async function connect(st: Frame) {
  await st.locator('#connect-btn').click()
  await expect(badge(st)).toHaveText(/^Running · /, { timeout: SYNC })
}

test.describe('module-avr-compiler', () => {
  test.setTimeout(240_000)
  let s: Setup | undefined

  test.afterEach(async () => {
    if (s) await closeSessions(s.teacher, s.student)
    s = undefined
  })

  test("a student's code is compiled in the station's browser, flashed and runs", async ({ browser }) => {
    s = await setup(browser)
    const st = await ready(s.station)
    const stu = await ready(s.student)

    // the station loads the compiler at its start
    await expect.poll(() => text(st), { timeout: FIRST_COMPILE }).toMatch(/Compiler ready \(\d+\.\d s\)/)
    await connect(st)
    await expect(badge(stu)).toHaveText('Running · Arduino Uno · 9600 baud', { timeout: SYNC })

    await upload(stu, BLINK)
    await expect(badge(stu)).toHaveText(/Flashing your code · \d+ %|Running/, { timeout: FIRST_COMPILE })
    await expect(badge(stu)).toHaveText('Running · Arduino Uno · 9600 baud', { timeout: SYNC })

    // the board holds exactly what arduino-cli builds (without LTO)
    expect(await arduino(st).uploads()).toBe(1)
    expect(await arduino(st).flashed()).toBe(programHex(BLINK_HEX))
    // the room sees the steps and the program's output
    await expect.poll(() => text(stu), { timeout: SYNC }).toMatch(/compiling .*'s code for the Arduino Uno/)
    await expect.poll(() => text(stu), { timeout: SYNC }).toContain('program started')
    // Emscripten's own notes stay out of the compiler log
    expect(await text(stu)).not.toContain('unsupported syscall')
  })

  test('a compile error reaches the student with file and line, and nothing is flashed', async ({ browser }) => {
    s = await setup(browser)
    const st = await ready(s.station)
    const stu = await ready(s.student)
    await connect(st)

    await upload(stu, 'void setup() {\n  pinMode(13, OUTPUT)\n}\nvoid loop() {}\n')
    await expect(badge(stu)).toHaveText(/Compile error in .*'s code/, { timeout: FIRST_COMPILE })
    const out = await text(stu)
    // paths as the compile server shows them: <sketch folder>/<file>:line:column
    expect(out).toMatch(/sketch\/sketch\.ino:3:1: error: expected ';' before '}' token/)
    expect(out).toContain('the board still runs the previous program')
    expect(await arduino(st).uploads()).toBe(0)
  })

  test('a sketch with a library (Servo) is built with the prebuilt library', async ({ browser }) => {
    s = await setup(browser)
    const st = await ready(s.station)
    const stu = await ready(s.student)
    await connect(st)

    await upload(stu, SERVO)
    await expect(badge(stu)).toHaveText(/Flashing your code · \d+ %|Running/, { timeout: FIRST_COMPILE })
    await expect(badge(stu)).toHaveText('Running · Arduino Uno · 9600 baud', { timeout: SYNC })
    expect(await arduino(st).flashed()).toBe(programHex(SERVO_HEX))
  })

  test('stationConfig compilerUrl replaces the published compiler', async ({ browser }) => {
    // the published URL is served (serveCompiler), so only the setting can make loading fail
    s = await setup(browser, { stationConfig: { compilerUrl: moduleUrl('no-such-compiler', 'compiler.js') } })
    const st = await ready(s.station)
    await expect.poll(() => text(st), { timeout: SYNC }).toContain('The compiler could not be loaded')
  })

  test('after a failed compiler download, the next upload loads it again', async ({ browser }) => {
    let failed = false
    // the station's first request for compiler.js fails, as on a short network drop
    const prepare = (context: BrowserContext) =>
      context.route(`${PUBLISHED_COMPILER}compiler.js`, (route) => {
        if (failed) return route.fallback()
        failed = true
        return route.fulfill({ status: 503 })
      })
    s = await setup(browser, { prepare })
    const st = await ready(s.station)
    const stu = await ready(s.student)
    await expect.poll(() => text(st), { timeout: SYNC }).toContain('The compiler could not be loaded')
    await connect(st)

    await upload(stu, BLINK)
    await expect(badge(stu)).toHaveText(/Flashing your code · \d+ %|Running/, { timeout: FIRST_COMPILE })
    await expect(badge(stu)).toHaveText('Running · Arduino Uno · 9600 baud', { timeout: SYNC })
    expect(await arduino(st).flashed()).toBe(programHex(BLINK_HEX))
  })
})
