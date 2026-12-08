import { BrowserContext, Page, expect, test } from '@playwright/test'
import { moduleUrl, serveModules } from '../../lib/modules'

/**
 * The flasher's copy of web-serial-polyfill (WebUSB as Web Serial, used by
 * Chrome on Android) with its patched read loop, against a fake USB device:
 * one transferIn at a time, and zero-length packets don't end the stream.
 */

const MODULE = 'module-station-flasher'

async function openModuleOrigin(context: BrowserContext): Promise<Page> {
  await serveModules(context)
  const page = await context.newPage()
  // any page of the module's origin can import its files; https, as WebUSB and Web Serial need a secure context
  await page.goto(moduleUrl(MODULE, 'lib/serial.js', { secure: true }))
  return page
}

test.describe('module-station-flasher WebUSB polyfill', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'WebUSB is Chromium only')

  test('reads one USB transfer at a time, in order, past zero-length packets', async ({ browser }) => {
    const context = await browser.newContext()
    const page = await openModuleOrigin(context)

    const result = await page.evaluate(async (url) => {
      const { SerialPort } = await import(url)
      // sync answer, empty packet, signature answer split over two packets, two empty packets, more data
      const packets = [[0x14, 0x10], [], [0x14, 0x1e], [0x95, 0x0f, 0x10], [], [], [1, 2, 3]]
      let inFlight = 0
      let maxInFlight = 0
      let next = 0
      const endpoint = (direction: string) => ({ direction, endpointNumber: 1, packetSize: 64 })
      const iface = (interfaceNumber: number, interfaceClass: number, endpoints: object[]) => ({
        interfaceNumber,
        alternates: [{ interfaceClass, endpoints }],
      })
      const device = {
        opened: false,
        configuration: {},
        vendorId: 0x2341,
        productId: 0x0043,
        configurations: [{ interfaces: [iface(0, 2, []), iface(1, 10, [endpoint('in'), endpoint('out')])] }],
        open: async () => {
          device.opened = true
        },
        close: async () => {
          device.opened = false
        },
        claimInterface: async () => {},
        controlTransferOut: async () => ({ status: 'ok' }),
        transferIn: async () => {
          maxInFlight = Math.max(maxInFlight, ++inFlight)
          await new Promise((resolve) => setTimeout(resolve, 5))
          inFlight--
          const packet = packets[next++]
          // after the last packet the board stays silent
          if (!packet) return new Promise(() => {})
          return { status: 'ok', data: new DataView(Uint8Array.from(packet).buffer) }
        },
      }

      const port = new SerialPort(device)
      await port.open({ baudRate: 115200 })
      const reader = port.readable.getReader()
      const bytes: number[] = []
      const silence = () => new Promise<null>((resolve) => setTimeout(() => resolve(null), 300))
      for (;;) {
        const read = await Promise.race([reader.read(), silence()])
        if (!read || read.done) break
        bytes.push(...read.value)
      }
      return { bytes, maxInFlight }
    }, moduleUrl(MODULE, 'lib/web-serial-polyfill.js', { secure: true }))

    expect(result.bytes).toEqual([0x14, 0x10, 0x14, 0x1e, 0x95, 0x0f, 0x10, 1, 2, 3])
    expect(result.maxInFlight).toBe(1)
    await context.close()
  })

  test('the station uses the polyfill on Android and Web Serial elsewhere', async ({ browser }) => {
    const which = async (userAgent?: string) => {
      const context = await browser.newContext(userAgent ? { userAgent } : {})
      const page = await openModuleOrigin(context)
      const answer = await page.evaluate(async (url) => {
        if (!navigator.serial || !navigator.usb) throw new Error('no Web Serial or WebUSB in this page')
        const { serial } = await import(url)
        return serial === navigator.serial ? 'web serial' : 'polyfill'
      }, moduleUrl(MODULE, 'lib/serial.js', { secure: true }))
      await context.close()
      return answer
    }

    expect(await which()).toBe('web serial')
    expect(
      await which(
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
      )
    ).toBe('polyfill')
  })
})
