import { BrowserContext, Frame, expect, test } from '@playwright/test'
import {
  Session,
  closeSessions,
  createClass,
  enterRoom,
  joinClass,
  openStation,
  setModules,
  stationRoom,
} from '../../lib/edrys'
import {
  THEME_BACKGROUND,
  countIgnored,
  moduleBackground,
  moduleFrame,
  moduleLanguage,
  moduleTheme,
  moduleUrl,
  serveModules,
  setClassroomTheme,
  setUserLanguage,
} from '../../lib/modules'

/**
 * module-hardware-control in a real edrys-Lite: a station with its local AD2
 * server, answered by the test.
 */

const MODULE = 'module-hardware-control'
const SERVER = 'http://localhost:5005'
const COMPONENTS = JSON.stringify([
  { type: 'button', name: 'Button 1', pin: 4 },
  { type: 'potentiometer', name: 'Voltage Control', channel: 0 },
])

// paths of the commands the station POSTed to the server, in this test
let commands: string[] = []

const prepare = async (context: BrowserContext) => {
  await serveModules(context)
  await context.route(`${SERVER}/**`, (route) => {
    if (route.request().method() === 'POST') commands.push(new URL(route.request().url()).pathname)
    return route.fulfill({
      contentType: 'application/json',
      headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' },
      body: JSON.stringify({ status: 'ok' }),
    })
  })
}

/** The module's iframe, once Edrys.onReady has run. */
async function ready(s: Session): Promise<Frame> {
  const frame = await moduleFrame(s, MODULE)
  await expect
    .poll(() => frame.evaluate(() => (window as any).Edrys?.ready).catch(() => false), { timeout: 30_000 })
    .toBe(true)
  return frame
}

test.describe('module-hardware-control', () => {
  let teacher: Session | undefined
  let station: Session | undefined

  test.beforeEach(async ({ browser }) => {
    const created = await createClass(browser, prepare)
    teacher = created.teacher
    await setModules(teacher, [
      { url: moduleUrl(MODULE), stationConfig: { serverUrl: SERVER, components: COMPONENTS } },
    ])
    station = await openStation(teacher, created.classUrl)
  })

  test.afterEach(async () => {
    // the station window shares the teacher's browser
    await closeSessions(teacher)
    teacher = station = undefined
  })

  test("the module follows the classroom's light or dark theme", async () => {
    const st = await ready(station!)
    await expect(st.locator('#status-text')).toHaveText('Connected')
    await expect(st.locator('.component-card')).toHaveCount(2)

    for (const theme of ['dark', 'light'] as const) {
      await setClassroomTheme(station!, theme)
      await expect.poll(() => moduleTheme(st)).toBe(theme)
      await expect.poll(() => moduleBackground(st)).toBe(THEME_BACKGROUND[theme])
    }
  })

  test("the controls follow the user's language", async () => {
    const st = await ready(station!)
    await expect(st.locator('#status-text')).toHaveText('Connected')

    await setUserLanguage(station!, 'de')
    await expect.poll(() => moduleLanguage(st)).toBe('de')
    await expect(st.getByRole('button', { name: 'Drücken' })).toBeVisible()
    // set from the script, so drawn again on the change
    await expect(st.locator('#status-text')).toHaveText('Verbunden')
  })
})

test.describe('module-hardware-control, students not allowed to control', () => {
  let teacher: Session | undefined
  let student: Session | undefined

  test.afterEach(async () => {
    await closeSessions(teacher, student)
    teacher = student = undefined
  })

  test("a blocked student's buttons never reach the hardware and they are told; a teacher still presses", async ({ browser }) => {
    commands = []
    const created = await createClass(browser, prepare)
    teacher = created.teacher
    await setModules(teacher, [
      {
        url: moduleUrl(MODULE),
        stationConfig: { serverUrl: SERVER, components: COMPONENTS, enable: { student: false, teacher: true } },
      },
    ])
    const station = await openStation(teacher, created.classUrl)
    const ignored = countIgnored(station, 'hardware-control')
    const room = await stationRoom(station)
    const joined = (student = await joinClass(browser, created.classUrl, prepare))
    await enterRoom(joined, room)
    await expect((await ready(station)).locator('#status-text')).toHaveText('Connected')
    const stu = await ready(joined)

    for (const name of ['Press', 'Release', 'Toggle']) await stu.getByRole('button', { name }).click()
    await expect.poll(ignored, { timeout: 15_000 }).toBe(3)
    expect(commands).toEqual([])
    await expect(stu.locator('#denied')).toBeVisible()
    await expect(stu.locator('#denied')).toHaveText(/^You may not control this hardware\./)

    // the station allows teachers
    await enterRoom(teacher, room)
    await (await ready(teacher)).getByRole('button', { name: 'Press' }).click()
    await expect.poll(() => commands, { timeout: 15_000 }).toEqual(['/press'])
  })
})
