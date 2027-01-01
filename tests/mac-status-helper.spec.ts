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
    expect(helper).toContain('display notification')
  })
})
