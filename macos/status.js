// JavaScript for Automation, run by the system osascript. Only the Host
// writes stdin. All user-supplied strings are data, never script or URLs.
ObjC.import('AppKit')

function makeMenu(state, target, zh) {
  const menu = $.NSMenu.alloc.initWithTitle('DSH')
  menu.autoenablesItems = false
  function label(title, symbol) {
    const item = $.NSMenuItem.alloc.initWithTitleActionKeyEquivalent(title, null, '')
    item.enabled = false
    if (symbol) item.image = $.NSImage.imageWithSystemSymbolNameAccessibilityDescription(symbol, title)
    menu.addItem(item)
  }
  function heading(title) {
    if ($.NSMenuItem.respondsToSelector('sectionHeaderWithTitle:')) {
      menu.addItem($.NSMenuItem.sectionHeaderWithTitle(title))
    } else label(title)
  }

  const counts = { running: 0, pending: 0, unread: 0 }
  for (const device of state.devices) {
    counts.running += device.running
    counts.pending += device.pending
    counts.unread += device.unread
  }
  const running = zh ? '运行中' : 'Running'
  const pending = zh ? '需回复' : 'Needs Reply'
  const unread = zh ? '已结束，未读' : 'Finished, Unread'
  heading(zh ? 'DSH 任务' : 'DSH Tasks')
  label(running + '  ' + counts.running, 'clock')
  label(pending + '  ' + counts.pending, 'bubble.left')
  label(unread + '  ' + counts.unread, 'checkmark.circle')
  if (state.devices.length) {
    menu.addItem($.NSMenuItem.separatorItem)
    heading(zh ? '设备' : 'Devices')
    for (const device of state.devices) {
      const details = []
      if (device.running) details.push(running + ' ' + device.running)
      if (device.pending) details.push(pending + ' ' + device.pending)
      if (device.unread) details.push(unread + ' ' + device.unread)
      if (device.stale) details.push(zh ? '上次同步' : 'Last Known')
      if (!details.length) details.push(zh ? '空闲' : 'Idle')
      label((device.name || (zh ? '本机' : 'This Mac')) + '    ' + details.join(' · '))
    }
  }
  if (state.origin) {
    menu.addItem($.NSMenuItem.separatorItem)
    const open = $.NSMenuItem.alloc.initWithTitleActionKeyEquivalent(zh ? '打开 DSH' : 'Open DSH', 'openDSH:', '')
    open.target = target
    open.representedObject = state.origin
    menu.addItem(open)
  }
  return { menu, unread: counts.unread }
}

function run(argv) {
  const app = $.NSApplication.sharedApplication
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory)
  if (Number($.NSScreen.screens.count) === 0) return
  const zh = ObjC.unwrap($.NSLocale.preferredLanguages.firstObject).startsWith('zh')
  const input = $.NSFileHandle.fileHandleWithStandardInput
  const center = $.NSNotificationCenter.defaultCenter
  const bar = $.NSStatusBar.systemStatusBar
  let status
  let title = 'DSH'
  let buffer = ''
  function render(state) {
    if (state.menu) {
      if (!status) {
        status = bar.statusItemWithLength($.NSVariableStatusItemLength)
        const icon = argv[0] && $.NSImage.alloc.initWithContentsOfFile(argv[0])
        if (icon && icon.isValid) {
          icon.template = true
          icon.size = $.NSMakeSize(20, 20)
          status.button.image = icon
          status.button.imagePosition = $.NSImageLeft
          title = ''
        }
        status.button.toolTip = zh ? 'DSH 任务' : 'DSH Tasks'
      }
      const model = makeMenu(state, delegate, zh)
      status.menu = model.menu
      status.button.title = title + (model.unread ? ' ✓' : '')
    }
    if (state.completed) {
      const host = Application.currentApplication()
      host.includeStandardAdditions = true
      const message = zh ? state.completed + ' 个任务已结束' :
        state.completed + (state.completed === 1 ? ' task finished' : ' tasks finished')
      try { host.displayNotification(message, { withTitle: 'DSH' }) } catch (_) { /* notifications may be disabled */ }
    }
  }
  ObjC.registerSubclass({
    name: 'DSHTaskMenuDelegate',
    methods: {
      'openDSH:': { types: ['void', ['id']], implementation(sender) {
        $.NSWorkspace.sharedWorkspace.openURL($.NSURL.URLWithString(sender.representedObject))
      } },
      'receive:': { types: ['void', ['id']], implementation() {
        const bytes = input.availableData
        // JXA can bridge NSUInteger as the string "0".
        if (Number(bytes.length) === 0) {
          center.removeObserver(delegate)
          if (status) bar.removeStatusItem(status)
          app.terminate(null)
          return
        }
        buffer += ObjC.unwrap($.NSString.alloc.initWithDataEncoding(bytes, $.NSUTF8StringEncoding))
        const lines = buffer.split('\n')
        buffer = lines.pop()
        for (const line of lines) if (line) render(JSON.parse(line))
        input.waitForDataInBackgroundAndNotify
      } },
    },
  })
  const delegate = $.DSHTaskMenuDelegate.alloc.init
  center.addObserverSelectorNameObject(delegate, 'receive:', $.NSFileHandleDataAvailableNotification, input)
  input.waitForDataInBackgroundAndNotify
  app.run
}
