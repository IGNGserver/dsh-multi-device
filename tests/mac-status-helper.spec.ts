import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const helper = readFileSync(new URL('../macos/status.applescript', import.meta.url), 'utf8')

describe('macOS status helper runtime', () => {
  // macOS 27 with AMFI's library validation rejecting unsigned temp mappings:
  // JXA's ObjC.registerSubclass allocates libffi closure trampolines at
  // registration, and every rejected retry leaks an amfid ipc-port reference
  // until os_refcnt overflows and the kernel panics. Handler-based
  // AppleScriptObjC callbacks never allocate those closures.
  it('keeps handler-based AppleScriptObjC instead of JXA ObjC block bridging', () => {
    expect(helper).toContain('use framework "AppKit"')
    expect(helper).not.toMatch(/ObjC\.registerSubclass|JSOCClosure|ffi_closure|\$\.[A-Za-z]/)
    expect(helper).toContain('on receive:aNotification')
    expect(helper).toContain('on openDSH:sender')
    expect(helper).toContain('on openSession:sender')
    expect(helper).toContain('on openDevice:sender')
    expect(helper).toContain('on markAllRead:sender')
    expect(helper).toContain('on toggleMute:sender')
    expect(helper).toContain('on menuWillOpen:aMenu')
    expect(helper).toContain('on menuDidClose:aMenu')
    expect(helper).toContain('display notification')
    expect(helper).not.toContain('" ✓"')
    // Ensures stdin keeps listening even if one chunk fails UTF-8 decoding.
    const missingIdx = helper.indexOf('if chunkText is missing value then')
    expect(missingIdx).toBeGreaterThan(-1)
    expect(helper.slice(missingIdx, missingIdx + 120)).toContain('waitForDataInBackgroundAndNotify()')
  })
})
