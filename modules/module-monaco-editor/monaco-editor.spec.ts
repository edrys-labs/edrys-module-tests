import { Browser, BrowserContext, Frame, Locator, expect, test } from '@playwright/test'
import {
  ModuleEntry,
  Session,
  closeSessions,
  closeSideMenu,
  createClass,
  joinClass,
  openStation,
  setModules,
} from '../../lib/edrys'
import {
  THEME_BACKGROUND,
  moduleBackground,
  moduleFrame,
  moduleLanguage,
  moduleTheme,
  moduleUrl,
  serveModules,
  setClassroomTheme,
  setUserLanguage,
} from '../../lib/modules'
import { setUsername } from '../../lib/edrys'

/**
 * module-monaco-editor in a real edrys-Lite: a teacher and a student in the
 * lobby (the module is shown everywhere). The code is a Y.Text in the room's
 * shared state, so typing on one peer shows up on the others; Execute sends
 * the code (or the selection) as a message under `runCommand`.
 */

const MODULE = 'module-monaco-editor'
// the published URL is docs/index.html, built from src/ (npm run build);
// docs/ is not committed: run `npm run build` in the module before the tests
const ENTRY = 'docs/index.html'
// time for a change to travel between peers
const SYNC = 15_000

const CODE = 'int first = 1;\nint second = 2;'
// Both are opt-in: one shared document, and a language selector for teachers and stations.
const SHARED = { synchronize: true, showLanguageSelector: true }

const prepare = async (context: BrowserContext) => {
  await serveModules(context)
}

// ---------------------------------------------------------------------------
// Module-specific helpers

/** Wait until onReady has created the editor, then close the side menu that covers it in the lobby. */
async function whenReady(s: Session, frame: Frame): Promise<Frame> {
  await expect(frame.locator('.monaco-editor')).toBeVisible({ timeout: 30_000 })
  await expect(frame.locator('#lang-badge')).not.toBeEmpty()
  await closeSideMenu(s)
  return frame
}

/** The module's iframe, once the editor is up. */
async function ready(s: Session): Promise<Frame> {
  return whenReady(s, await moduleFrame(s, MODULE))
}

/** The iframe loaded from exactly `url`, for rooms with two editors (moduleFrame matches by prefix). */
async function readyAt(s: Session, url: string): Promise<Frame> {
  let frame: Frame | undefined
  await expect.poll(() => !!(frame = s.page.frames().find((f) => f.url() === url)), { timeout: 30_000 }).toBe(true)
  return whenReady(s, frame!)
}

/**
 * Scroll the app so this module's iframe is in the window. A "tall" module is
 * taller than the window, so `end` brings its bottom control bar into view.
 * Chromium also stops painting cross-origin iframes that are off-screen.
 */
async function scrollTo(frame: Frame, block: 'start' | 'end') {
  const element = await frame.frameElement()
  await element.evaluate((e, block) => (e as Element).scrollIntoView({ block }), block)
}

/** The editor's text as rendered. Monaco reuses line nodes, so order them by position. */
async function code(frame: Frame): Promise<string> {
  await scrollTo(frame, 'start')
  return frame.evaluate(() =>
    (Array.from(document.querySelectorAll('.view-lines .view-line')) as HTMLElement[])
      .sort((a, b) => parseFloat(a.style.top) - parseFloat(b.style.top))
      .map((line) => (line.textContent || '').replace(/ /g, ' '))
      .join('\n')
  )
}

/**
 * Monaco's hidden input element. Send keys to it, not to `page.keyboard`:
 * after a click into a cross-origin iframe, Firefox can leave focus on the
 * app, and a typed `/` then opens its Quick Find bar instead of editing.
 */
const editorInput = (frame: Frame) => frame.locator('.monaco-editor textarea')

/** Type at the end of the code. Plain words only: Monaco auto-closes brackets and quotes. */
async function typeAtEnd(frame: Frame, text: string) {
  await scrollTo(frame, 'start')
  await frame.locator('.monaco-editor .view-lines').click()
  await editorInput(frame).press('Control+End')
  await editorInput(frame).pressSequentially(text)
}

/** Record the messages this frame receives from any module, to read them with `received()`. */
async function listen(frame: Frame) {
  await frame.evaluate(() => {
    const w = window as any
    w.__e2eMessages = []
    w.Edrys.onMessage((m: any) => w.__e2eMessages.push({ subject: m.subject, body: m.body }), true)
  })
}

const received = (frame: Frame): Promise<{ subject: string; body: string }[]> =>
  frame.evaluate(() => (window as any).__e2eMessages)

const execute = (frame: Frame) => frame.getByRole('button', { name: 'Execute' })
const reset = (frame: Frame) => frame.getByRole('button', { name: 'Reset' })

/** Click a button in the control bar, which sits at the bottom of the iframe. */
async function press(frame: Frame, button: (frame: Frame) => Locator) {
  await scrollTo(frame, 'end')
  await button(frame).click()
}
/** The pill in the control bar: shared / local only / not saved in this browser. */
const syncBadge = (frame: Frame) => frame.getByRole('status')
const languageSelect = (frame: Frame) => frame.locator('#lang-select')
const languageBadge = (frame: Frame) => frame.locator('#lang-badge')

/** A student who opens the class link and stays in the lobby. */
function addStudent(browser: Browser, classUrl: string) {
  return joinClass(browser, classUrl, prepare)
}

// ---------------------------------------------------------------------------

test.describe('module-monaco-editor', () => {
  let teacher: Session | undefined
  let student: Session | undefined
  let classUrl = ''

  /** Teacher creates the class with `modules`, then a student joins the lobby. */
  async function start(browser: Browser, modules: ModuleEntry[]) {
    const created = await createClass(browser, prepare)
    teacher = created.teacher
    classUrl = created.classUrl
    await setModules(teacher, modules)
    student = await addStudent(browser, classUrl)
  }

  const withConfig = (config: object): ModuleEntry[] => [{ url: moduleUrl(MODULE, ENTRY), config }]

  test.afterEach(async () => {
    // a station window shares the teacher's browser
    await closeSessions(teacher, student)
    teacher = student = undefined
  })

  test('each role sees the configured code once, and only its own controls', async ({ browser }) => {
    await start(browser, withConfig({ ...SHARED, value: CODE, language: 'python' }))
    const t = await ready(teacher!)
    const stu = await ready(student!)

    // the initial value is inserted once, not once per peer
    await expect.poll(() => code(t)).toBe(CODE)
    await expect.poll(() => code(stu)).toBe(CODE)

    // teacher: Execute, Reset (there is a value to reset to) and the language selector
    await expect(execute(t)).toBeVisible()
    await expect(reset(t)).toBeVisible()
    await expect(languageSelect(t)).toBeVisible()
    await expect(languageSelect(t)).toHaveValue('python')
    await expect(languageBadge(t)).toBeHidden()

    // student: Execute only; the language is shown, not selectable
    await expect(execute(stu)).toBeVisible()
    await expect(reset(stu)).toBeHidden()
    await expect(languageSelect(stu)).toBeHidden()
    await expect(languageBadge(stu)).toHaveText('python')
  })

  test('the station gets Reset and the language selector', async ({ browser }) => {
    await start(browser, withConfig({ ...SHARED, value: CODE }))
    // the station window shares the teacher's browser, closed with it
    const st = await ready(await openStation(teacher!, classUrl))

    await expect.poll(() => code(st)).toBe(CODE)
    await expect(execute(st)).toBeVisible()
    await expect(reset(st)).toBeVisible()
    await expect(languageSelect(st)).toBeVisible()
  })

  test('typing on one peer shows up on the other, both ways', async ({ browser }) => {
    await start(browser, withConfig({ ...SHARED, value: CODE }))
    const t = await ready(teacher!)
    const stu = await ready(student!)
    await expect.poll(() => code(stu)).toBe(CODE)

    await expect(syncBadge(stu)).toHaveText('shared')

    await typeAtEnd(t, ' // from teacher')
    await expect.poll(() => code(stu), { timeout: SYNC }).toBe(`${CODE} // from teacher`)

    await typeAtEnd(stu, ' and student')
    await expect.poll(() => code(t), { timeout: SYNC }).toBe(`${CODE} // from teacher and student`)
  })

  test('Execute sends the code, or only the selection, under runCommand', async ({ browser }) => {
    await start(browser, withConfig({ ...SHARED, value: CODE, runCommand: 'e2e-run' }))
    const t = await ready(teacher!)
    const stu = await ready(student!)
    await expect.poll(() => code(stu)).toBe(CODE)
    await listen(t)

    await press(stu, execute)
    await expect.poll(() => received(t), { timeout: SYNC }).toContainEqual({ subject: 'e2e-run', body: CODE })

    // select the last line
    await stu.locator('.monaco-editor .view-lines').click()
    await editorInput(stu).press('Control+End')
    await editorInput(stu).press('Shift+Home')
    await press(stu, execute)
    await expect.poll(() => received(t), { timeout: SYNC }).toContainEqual({ subject: 'e2e-run', body: 'int second = 2;' })
  })

  test('Reset restores the configured code for everyone', async ({ browser }) => {
    await start(browser, withConfig({ ...SHARED, value: CODE }))
    const t = await ready(teacher!)
    const stu = await ready(student!)

    await typeAtEnd(stu, ' // broken')
    await expect.poll(() => code(t), { timeout: SYNC }).toBe(`${CODE} // broken`)

    await press(t, reset)
    await expect.poll(() => code(t)).toBe(CODE)
    await expect.poll(() => code(stu), { timeout: SYNC }).toBe(CODE)
  })

  test("the teacher's language choice reaches the students", async ({ browser }) => {
    await start(browser, withConfig({ ...SHARED, value: CODE, language: 'cpp' }))
    const t = await ready(teacher!)
    const stu = await ready(student!)
    await expect(languageBadge(stu)).toHaveText('cpp')

    await languageSelect(t).selectOption('python')
    await expect(languageBadge(stu)).toHaveText('python', { timeout: SYNC })
  })

  test('a student who joins later sees the current code', async ({ browser }) => {
    await start(browser, withConfig({ ...SHARED, value: CODE }))
    const t = await ready(teacher!)
    await typeAtEnd(t, ' // edited')

    const late = await addStudent(browser, classUrl)
    try {
      const frame = await ready(late)
      await expect.poll(() => code(frame), { timeout: SYNC }).toBe(`${CODE} // edited`)
    } finally {
      await closeSessions(late)
    }
  })

  test('a student who joins later sees the current language', async ({ browser }) => {
    await start(browser, withConfig({ ...SHARED, value: CODE, language: 'cpp' }))
    const t = await ready(teacher!)
    const stu = await ready(student!)
    await languageSelect(t).selectOption('python')
    await expect(languageBadge(stu)).toHaveText('python', { timeout: SYNC })

    const late = await addStudent(browser, classUrl)
    try {
      const frame = await ready(late)
      await expect(languageBadge(frame)).toHaveText('python', { timeout: SYNC })
    } finally {
      await closeSessions(late)
    }
  })

  test('readOnly and theme are applied', async ({ browser }) => {
    await start(browser, withConfig({ value: CODE, readOnly: true, theme: 'vs-dark' }))
    const t = await ready(teacher!)
    const stu = await ready(student!)

    for (const frame of [t, stu]) {
      await expect(frame.locator('.monaco-editor.vs-dark')).toBeVisible()
      await expect(execute(frame)).toBeHidden()
      await expect(reset(frame)).toBeHidden()
    }

    // typing is a local action, so its absence shows right away
    await typeAtEnd(t, ' // not allowed')
    expect(await code(t)).toBe(CODE)
  })

  test('without synchronize, every peer edits its own copy', async ({ browser }) => {
    await start(browser, withConfig({ value: CODE }))
    const t = await ready(teacher!)
    const stu = await ready(student!)
    await expect.poll(() => code(stu)).toBe(CODE)
    await expect(syncBadge(t)).toHaveText('local only')
    await listen(stu)

    await typeAtEnd(t, ' // only mine')
    // Execute travels the same way as a state update would; once the student
    // has the message, a synced edit would have arrived too.
    await press(t, execute)
    await expect.poll(() => received(stu), { timeout: SYNC }).toContainEqual({
      subject: 'execute',
      body: `${CODE} // only mine`,
    })
    expect(await code(stu)).toBe(CODE)
  })

  test('without synchronize, the own copy is kept across reloads until the start code changes', async ({ browser }) => {
    await start(browser, withConfig({ value: CODE }))
    const t = await ready(teacher!)
    await ready(student!)

    // reloaded right after typing: the save on pagehide keeps the last keystrokes
    await typeAtEnd(t, ' // mine')
    await teacher!.page.reload()
    await expect.poll(async () => code(await ready(teacher!)), { timeout: SYNC }).toBe(`${CODE} // mine`)
    // kept in the teacher's browser only
    expect(await code(await ready(student!))).toBe(CODE)

    // a new start code replaces the old copy
    await setModules(teacher!, withConfig({ value: '// new task' }))
    await teacher!.page.reload()
    await expect.poll(async () => code(await ready(teacher!)), { timeout: SYNC }).toBe('// new task')
  })

  test('without synchronize, the pill says so when the browser refuses to keep the copy', async ({ browser }) => {
    await start(browser, withConfig({ value: CODE }))
    const stu = await ready(student!)
    await expect(syncBadge(stu)).toHaveText('local only')
    await stu.evaluate(() => {
      Storage.prototype.setItem = () => {
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError')
      }
    })

    await typeAtEnd(stu, ' // mine')
    await expect(syncBadge(stu)).toHaveText('not saved in this browser')
    await expect(syncBadge(stu)).toHaveClass(/\bwarn\b/)
  })

  test('with synchronize, a copy saved in local mode is not used', async ({ browser }) => {
    await start(browser, withConfig({ value: CODE }))
    await typeAtEnd(await ready(teacher!), ' // local')
    await teacher!.page.reload()
    await expect.poll(async () => code(await ready(teacher!)), { timeout: SYNC }).toBe(`${CODE} // local`)

    await setModules(teacher!, withConfig({ ...SHARED, value: CODE }))
    await teacher!.page.reload()
    await expect.poll(async () => code(await ready(teacher!)), { timeout: SYNC }).toBe(CODE)
  })

  test('two editors with different editorIds in one room stay independent', async ({ browser }) => {
    const first = moduleUrl(MODULE, ENTRY)
    const second = moduleUrl(MODULE, `${ENTRY}?second`)
    await start(browser, [
      { url: first, config: { ...SHARED, editorId: 'one', value: '// first' } },
      { url: second, config: { ...SHARED, editorId: 'two', value: '// second' } },
    ])
    const t1 = await readyAt(teacher!, first)
    const s1 = await readyAt(student!, first)
    const s2 = await readyAt(student!, second)
    await expect.poll(() => code(s2)).toBe('// second')

    await typeAtEnd(t1, ' edited')
    await expect.poll(() => code(s1), { timeout: SYNC }).toBe('// first edited')
    expect(await code(s2)).toBe('// second')
  })

  test("theme auto follows the classroom's light or dark theme", async ({ browser }) => {
    await start(browser, withConfig({ value: CODE }))
    const t = await ready(teacher!)
    const editorBackground = () =>
      t.locator('.monaco-editor .monaco-editor-background').first().evaluate((e) => getComputedStyle(e).backgroundColor)

    for (const theme of ['dark', 'light'] as const) {
      await setClassroomTheme(teacher!, theme)
      await expect.poll(() => moduleTheme(t)).toBe(theme)
      await expect.poll(() => moduleBackground(t)).toBe(THEME_BACKGROUND[theme])
      await expect.poll(editorBackground).toBe(THEME_BACKGROUND[theme])
    }
    expect(await code(t)).toBe(CODE)
  })

  test("the controls follow the user's language, for that user only", async ({ browser }) => {
    await start(browser, withConfig({ ...SHARED, value: CODE }))
    const t = await ready(teacher!)
    const stu = await ready(student!)
    await expect(syncBadge(t)).toHaveText('shared')

    await setUserLanguage(teacher!, 'de')
    await expect.poll(() => moduleLanguage(t)).toBe('de')
    await expect(t.locator('#btn-execute')).toHaveText('Ausführen')
    await expect(t.locator('#btn-reset')).toHaveText('Zurücksetzen')
    await expect(syncBadge(t)).toHaveText('geteilt')
    await expect(languageSelect(t)).toHaveAttribute('aria-label', 'Sprache')

    // a new page gets the language with its first update (not ready(): the app is German now)
    await teacher!.page.reload()
    await expect(syncBadge(await moduleFrame(teacher!, MODULE))).toHaveText('geteilt', { timeout: 30_000 })

    await expect(syncBadge(stu)).toHaveText('shared')
    await expect(execute(stu)).toBeVisible()
  })

  test('a config saved with the settings form does what the teacher ticked', async ({ browser }) => {
    // What ModuleConfigForm saves when the teacher fills in value and language and
    // ticks only synchronize: other booleans false, radios on their first option,
    // the rest empty.
    await start(
      browser,
      withConfig({
        editorId: '',
        value: CODE,
        runCommand: '',
        language: 'python',
        theme: 'auto',
        synchronize: true,
        readOnly: false,
        showLanguageSelector: false,
      })
    )
    const t = await ready(teacher!)
    const stu = await ready(student!)

    // the teacher did not ask for the selector, so it shows the badge
    await expect(languageSelect(t)).toBeHidden()
    await expect(languageBadge(t)).toHaveText('python')

    await typeAtEnd(t, ' // from teacher')
    await expect.poll(() => code(stu), { timeout: SYNC }).toBe(`${CODE} // from teacher`)

    // empty fields fall back to their defaults
    await listen(t)
    await press(stu, execute)
    await expect.poll(() => received(t), { timeout: SYNC }).toContainEqual({
      subject: 'execute',
      body: `${CODE} // from teacher`,
    })
  })

  // -------------------------------------------------------------------------
  // Multi-file mode: `file` in the config, one tab per file

  test.describe('multi-file', () => {
    const MAIN = 'int main() { return 0; }'
    const UTIL = '// helpers'
    const FILES = { 'main.cpp': MAIN, 'util.h': UTIL, 'run.py': 'print(1)' }
    const MULTI = { ...SHARED, file: FILES }

    const tab = (frame: Frame, name: string) => frame.getByRole('tab', { name })

    /**
     * Click a tab. The tabs are the iframe's top edge, which scrollTo(start)
     * leaves under the app bar; Playwright checks the hit target inside the
     * frame only, so it would click the app bar. Scroll the app back to the
     * top, where the module starts below the bar.
     */
    async function openTab(frame: Frame, name: string) {
      const element = await frame.frameElement()
      await element.evaluate((e) => {
        for (let p = e.parentElement; p; p = p.parentElement) p.scrollTop = 0
        window.scrollTo(0, 0)
      })
      await tab(frame, name).click()
      await expect(tab(frame, name)).toHaveAttribute('aria-selected', 'true')
    }

    test('shows one tab per file, each with its own code and language', async ({ browser }) => {
      await start(browser, withConfig(MULTI))
      const t = await ready(teacher!)
      const stu = await ready(student!)

      for (const frame of [t, stu]) {
        await expect(frame.getByRole('tab')).toHaveText(Object.keys(FILES))
        await expect(tab(frame, 'main.cpp')).toHaveAttribute('aria-selected', 'true')
        await expect.poll(() => code(frame)).toBe(MAIN)
      }

      // the language follows the extension; there is no selector to override it
      await expect(languageSelect(t)).toBeHidden()
      await expect(languageBadge(stu)).toHaveText('cpp')
      await openTab(stu, 'run.py')
      await expect.poll(() => code(stu)).toBe('print(1)')
      await expect(languageBadge(stu)).toHaveText('python')
    })

    test('an edit reaches the other peers in the same file only', async ({ browser }) => {
      await start(browser, withConfig(MULTI))
      const t = await ready(teacher!)
      const stu = await ready(student!)

      await openTab(t, 'util.h')
      await typeAtEnd(t, ' edited')

      // the student is still on main.cpp, which is unchanged
      await openTab(stu, 'util.h')
      await expect.poll(() => code(stu), { timeout: SYNC }).toBe(`${UTIL} edited`)
      await openTab(stu, 'main.cpp')
      expect(await code(stu)).toBe(MAIN)
    })

    test('Execute sends every file as {"file": ...}', async ({ browser }) => {
      await start(browser, withConfig({ ...MULTI, runCommand: 'e2e-run' }))
      const t = await ready(teacher!)
      const stu = await ready(student!)
      await expect.poll(() => code(stu)).toBe(MAIN)
      await listen(t)

      await openTab(stu, 'util.h')
      await typeAtEnd(stu, ' edited')
      await press(stu, execute)

      const expected = JSON.stringify({ file: { ...FILES, 'util.h': `${UTIL} edited` } })
      await expect.poll(() => received(t), { timeout: SYNC }).toContainEqual({ subject: 'e2e-run', body: expected })
    })

    test('Reset restores every file', async ({ browser }) => {
      await start(browser, withConfig(MULTI))
      const t = await ready(teacher!)
      const stu = await ready(student!)

      await typeAtEnd(stu, ' // broken')
      await openTab(stu, 'util.h')
      await typeAtEnd(stu, ' broken')
      await expect.poll(() => code(t), { timeout: SYNC }).toBe(`${MAIN} // broken`)

      await press(t, reset)
      await expect.poll(() => code(stu), { timeout: SYNC }).toBe(UTIL)
      await openTab(stu, 'main.cpp')
      await expect.poll(() => code(stu), { timeout: SYNC }).toBe(MAIN)
    })

    test('a student who joins later sees the edits in every file', async ({ browser }) => {
      await start(browser, withConfig(MULTI))
      const t = await ready(teacher!)
      await openTab(t, 'util.h')
      await typeAtEnd(t, ' edited')

      const late = await addStudent(browser, classUrl)
      try {
        const frame = await ready(late)
        await expect.poll(() => code(frame), { timeout: SYNC }).toBe(MAIN)
        await openTab(frame, 'util.h')
        await expect.poll(() => code(frame), { timeout: SYNC }).toBe(`${UTIL} edited`)
      } finally {
        await closeSessions(late)
      }
    })

    test("a caret shows the peer's chosen name, also after a rename, in the same colour", async ({ browser }) => {
      await start(browser, withConfig(MULTI))
      const t = await ready(teacher!)
      const stu = await ready(student!)
      await openTab(t, 'util.h')
      await typeAtEnd(t, ' here')
      await openTab(stu, 'util.h')
      const caret = stu.locator('.yRemoteSelectionHead')
      await expect(caret).toHaveCount(1, { timeout: SYNC })

      const before = (property: string) =>
        caret.evaluate((e, p) => getComputedStyle(e, '::before').getPropertyValue(p), property)
      await expect.poll(() => before('content'), { timeout: SYNC }).toMatch(/^"[0-9a-f]{8}"$/)
      const colour = await before('background-color')

      await setUsername(teacher!, 'Müller "😀"')
      await expect.poll(() => before('content'), { timeout: SYNC }).toBe('"Müller \\"😀\\""')
      expect(await before('background-color')).toBe(colour)
    })

    test("a peer's caret shows only in the file it is in", async ({ browser }) => {
      await start(browser, withConfig(MULTI))
      const t = await ready(teacher!)
      const stu = await ready(student!)
      const caret = (frame: Frame) => frame.locator('.yRemoteSelectionHead')

      // the teacher's caret sits in util.h; the student looks at main.cpp
      await openTab(t, 'util.h')
      await typeAtEnd(t, ' here')
      await openTab(stu, 'util.h')
      await expect(caret(stu)).toHaveCount(1, { timeout: SYNC })

      await openTab(stu, 'main.cpp')
      await expect(caret(stu)).toHaveCount(0)

      // and it is drawn again on the way back
      await openTab(stu, 'util.h')
      await expect(caret(stu)).toHaveCount(1)
    })

    test('without synchronize, the tabs still work locally', async ({ browser }) => {
      await start(browser, withConfig({ file: FILES }))
      const stu = await ready(student!)
      await expect(syncBadge(stu)).toHaveText('local only')

      await openTab(stu, 'util.h')
      await expect.poll(() => code(stu)).toBe(UTIL)
      await typeAtEnd(stu, ' mine')
      await openTab(stu, 'main.cpp')
      await openTab(stu, 'util.h')
      expect(await code(stu)).toBe(`${UTIL} mine`)

      // each file's copy is kept across a reload
      await student!.page.reload()
      const again = await ready(student!)
      await openTab(again, 'util.h')
      await expect.poll(() => code(again), { timeout: SYNC }).toBe(`${UTIL} mine`)
      await openTab(again, 'main.cpp')
      expect(await code(again)).toBe(MAIN)
    })
  })
})
