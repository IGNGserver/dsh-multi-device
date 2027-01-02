-- DSH multi-device macOS menu-bar helper.
-- AppleScriptObjC on purpose: JXA's subclass registration builds libffi
-- closure trampolines at registration. With AMFI's library validation
-- rejecting those unsigned temp mappings, every retry leaks an amfid
-- ipc-port reference until os_refcnt overflows and the kernel panics.
-- Handler-based AppleScriptObjC callbacks do not allocate those closures.

use framework "Foundation"
use framework "AppKit"
use scripting additions

property statusBar : missing value
property statusItem : missing value
property inputHandle : missing value
property outputHandle : missing value
property noteCenter : missing value
property pendingText : ""
property iconFile : ""
property isChinese : false
property titleBase : "DSH"
property menuIsOpen : false
property deferredState : missing value
property deferredOrigin : ""
property baseIconImage : missing value
property dotIconImage : missing value

on run argv
	try
		if ((current application's NSScreen's screens())'s |count|() as integer) = 0 then return
	on error
		return
	end try
	if (count of argv) > 0 then set my iconFile to item 1 of argv
	set langText to ((current application's NSLocale's preferredLanguages())'s firstObject()) as text
	if langText starts with "zh" then set my isChinese to true
	set appRef to current application's NSApplication's sharedApplication()
	appRef's setActivationPolicy:(current application's NSApplicationActivationPolicyAccessory)
	set my statusBar to current application's NSStatusBar's systemStatusBar()
	set my inputHandle to current application's NSFileHandle's fileHandleWithStandardInput()
	set my outputHandle to current application's NSFileHandle's fileHandleWithStandardOutput()
	set my noteCenter to current application's NSNotificationCenter's defaultCenter()
	noteCenter's addObserver:me selector:"receive:" |name|:(current application's NSFileHandleDataAvailableNotification) |object|:inputHandle
	inputHandle's waitForDataInBackgroundAndNotify()
	appRef's |run|()
end run

on receive:aNotification
	set theData to inputHandle's availableData()
	if (theData's |length|() as integer) = 0 then
		noteCenter's removeObserver:me
		if statusItem is not missing value then statusBar's removeStatusItem:statusItem
		(current application's NSApplication's sharedApplication())'s terminate:(missing value)
		return
	end if
	set chunkText to current application's NSString's alloc()'s initWithData:theData encoding:(current application's NSUTF8StringEncoding)
	if chunkText is missing value then
		inputHandle's waitForDataInBackgroundAndNotify()
		return
	end if
	set my pendingText to pendingText & (chunkText as text)
	set AppleScript's text item delimiters to linefeed
	set parts to pendingText's text items
	set my pendingText to last item of parts
	set AppleScript's text item delimiters to ""
	repeat with lineIndex from 1 to (count of parts) - 1
		set oneLine to item lineIndex of parts
		if oneLine is not "" then
			try
				renderLine(oneLine)
			on error
				-- Ignore one malformed line; the next snapshot replaces it.
			end try
		end if
	end repeat
	inputHandle's waitForDataInBackgroundAndNotify()
end receive:

on menuWillOpen:aMenu
	set my menuIsOpen to true
end menuWillOpen:

on menuDidClose:aMenu
	set my menuIsOpen to false
	if deferredState is not missing value then
		set nextState to deferredState
		set nextOrigin to deferredOrigin
		set my deferredState to missing value
		set my deferredOrigin to ""
		try
			renderMenu(nextState, nextOrigin)
		end try
	end if
end menuDidClose:

on renderLine(lineText)
	set nsLine to current application's NSString's stringWithString:lineText
	set lineData to nsLine's dataUsingEncoding:(current application's NSUTF8StringEncoding)
	set parsedState to current application's NSJSONSerialization's JSONObjectWithData:lineData options:0 |error|:(missing value)
	if parsedState is missing value then return
	set menuOn to ((parsedState's objectForKey:"menu")'s boolValue()) as boolean
	set originText to safeString(parsedState's objectForKey:"origin", "")
	if menuOn then
		if menuIsOpen then
			set my deferredState to parsedState
			set my deferredOrigin to originText
		else
			renderMenu(parsedState, originText)
		end if
	else if statusItem is not missing value then
		statusBar's removeStatusItem:statusItem
		set my statusItem to missing value
		set my deferredState to missing value
	end if
	set notifications to parsedState's objectForKey:"notifications"
	if notifications is not missing value then
		if (notifications's |className|() as text) is not "NSNull" then
			notifyBatch(notifications)
		end if
	end if
end renderLine

on ensureIcons()
	if baseIconImage is not missing value then return
	if iconFile is "" then return
	set loaded to current application's NSImage's alloc()'s initWithContentsOfFile:iconFile
	if loaded is missing value then return
	if not ((loaded's isValid()) as boolean) then return
	loaded's setTemplate:true
	loaded's setSize:{18, 18}
	set my baseIconImage to loaded
	set my titleBase to ""
	try
		set badged to current application's NSImage's alloc()'s initWithSize:{18, 18}
		badged's lockFocus()
		loaded's drawInRect:{{0, 0}, {18, 18}} fromRect:{{0, 0}, {0, 0}} operation:(current application's NSCompositingOperationSourceOver) fraction:1.0
		set dotPath to current application's NSBezierPath's bezierPathWithOvalInRect:{{13, 13}, {4.5, 4.5}}
		(current application's NSColor's blackColor())'s setFill()
		dotPath's fill()
		badged's unlockFocus()
		badged's setTemplate:true
		set my dotIconImage to badged
	on error
		set my dotIconImage to loaded
	end try
end ensureIcons

on renderMenu(parsedState, originText)
	ensureIcons()
	if statusItem is missing value then
		set my statusItem to statusBar's statusItemWithLength:(current application's NSVariableStatusItemLength)
		set theButton to statusItem's button()
		if baseIconImage is not missing value then
			theButton's setImage:baseIconImage
			theButton's setImagePosition:(current application's NSImageLeft)
		end if
	end if
	set theButton to statusItem's button()
	set countsObj to parsedState's objectForKey:"counts"
	set totalFailed to safeInt(countsObj, "failed")
	set totalPending to safeInt(countsObj, "pending")
	set totalRunning to safeInt(countsObj, "running")
	set totalUnread to safeInt(countsObj, "unread")
	set mutedOn to ((parsedState's objectForKey:"muted")'s boolValue()) as boolean

	set builtMenu to buildMenu(parsedState, originText, totalFailed, totalPending, totalRunning, totalUnread, mutedOn)
	builtMenu's setDelegate:me
	statusItem's setMenu:builtMenu

	set tipText to buildSummaryLine(totalFailed, totalPending, totalRunning, totalUnread)
	theButton's setToolTip:("DSH · " & tipText)

	if totalFailed > 0 then
		if baseIconImage is not missing value then theButton's setImage:baseIconImage
		setButtonCount(theButton, totalFailed, current application's NSColor's systemRedColor())
	else if totalPending > 0 then
		if baseIconImage is not missing value then theButton's setImage:baseIconImage
		setButtonCount(theButton, totalPending, current application's NSColor's systemOrangeColor())
	else if totalRunning > 0 then
		if baseIconImage is not missing value then theButton's setImage:baseIconImage
		setButtonCount(theButton, totalRunning, missing value)
	else if totalUnread > 0 then
		if dotIconImage is not missing value then
			theButton's setImage:dotIconImage
			theButton's setTitle:my titleBase
		else
			theButton's setTitle:(my titleBase & " •")
		end if
	else
		if baseIconImage is not missing value then theButton's setImage:baseIconImage
		theButton's setTitle:my titleBase
	end if
end renderMenu

on setButtonCount(theButton, countNum, tintColor)
	set labelStr to (countNum as text)
	if my titleBase is "" then
		set labelStr to " " & labelStr
	else
		set labelStr to my titleBase & " " & labelStr
	end if
	if tintColor is missing value then
		theButton's setTitle:labelStr
		return
	end if
	try
		set fontObj to current application's NSFont's menuBarFontOfSize:0
		set attrDict to current application's NSDictionary's dictionaryWithObjects:{fontObj, tintColor} forKeys:{current application's NSFontAttributeName, current application's NSForegroundColorAttributeName}
		set attrTitle to current application's NSAttributedString's alloc()'s initWithString:labelStr attributes:attrDict
		theButton's setAttributedTitle:attrTitle
	on error
		theButton's setTitle:labelStr
	end try
end setButtonCount

on buildSummaryLine(totalFailed, totalPending, totalRunning, totalUnread)
	set parts to {}
	if totalFailed > 0 then set end of parts to (totalFailed as text) & localized(" 失败", " failed")
	if totalPending > 0 then set end of parts to (totalPending as text) & localized(" 需回复", " waiting")
	if totalRunning > 0 then set end of parts to (totalRunning as text) & localized(" 运行中", " running")
	if totalUnread > 0 then set end of parts to (totalUnread as text) & localized(" 未读", " unread")
	if (count of parts) = 0 then return localized("空闲 · 一切正常", "Idle · All clear")
	set AppleScript's text item delimiters to " · "
	set joined to parts as text
	set AppleScript's text item delimiters to ""
	return joined
end buildSummaryLine

on buildMenu(parsedState, originText, totalFailed, totalPending, totalRunning, totalUnread, mutedOn)
	set builtMenu to current application's NSMenu's alloc()'s initWithTitle:"DSH"
	builtMenu's setAutoenablesItems:false

	addHeading(builtMenu, buildSummaryLine(totalFailed, totalPending, totalRunning, totalUnread))

	set itemsList to parsedState's objectForKey:"items"
	if itemsList is not missing value then
		if (itemsList's |className|() as text) is not "NSNull" then
			set itemCount to itemsList's |count|() as integer
			if itemCount > 0 then
				builtMenu's addItem:(current application's NSMenuItem's separatorItem())
				addHeading(builtMenu, localized("需要关注", "Attention"))
				repeat with idx from 0 to itemCount - 1
					set oneItem to itemsList's objectAtIndex:idx
					addSessionItem(builtMenu, oneItem, originText, true)
				end repeat
			end if
		end if
	end if

	set devices to parsedState's objectForKey:"devices"
	if devices is not missing value then
		if (devices's |className|() as text) is not "NSNull" then
			set deviceCount to devices's |count|() as integer
			if deviceCount > 0 then
				builtMenu's addItem:(current application's NSMenuItem's separatorItem())
				addHeading(builtMenu, localized("设备", "Devices"))
				repeat with deviceIndex from 0 to deviceCount - 1
					set oneDevice to devices's objectAtIndex:deviceIndex
					addDeviceRow(builtMenu, oneDevice, originText)
				end repeat
			end if
		end if
	end if

	builtMenu's addItem:(current application's NSMenuItem's separatorItem())
	set openItem to current application's NSMenuItem's alloc()'s initWithTitle:(localized("打开 DSH", "Open DSH")) action:"openDSH:" keyEquivalent:""
	openItem's setTarget:me
	openItem's setRepresentedObject:originText
	set openSym to tintedSymbol("macwindow", missing value, "Open DSH")
	if openSym is not missing value then openItem's setImage:openSym
	builtMenu's addItem:openItem

	if (totalFailed + totalUnread) > 0 then
		set clearItem to current application's NSMenuItem's alloc()'s initWithTitle:(localized("全部标为已读", "Mark All as Read")) action:"markAllRead:" keyEquivalent:""
		clearItem's setTarget:me
		set clearSym to tintedSymbol("checkmark.circle", missing value, "Mark All as Read")
		if clearSym is not missing value then clearItem's setImage:clearSym
		builtMenu's addItem:clearItem
	end if

	set muteItem to current application's NSMenuItem's alloc()'s initWithTitle:(localized("静音通知", "Mute Notifications")) action:"toggleMute:" keyEquivalent:""
	muteItem's setTarget:me
	if mutedOn then
		muteItem's setState:(current application's NSControlStateValueOn)
	else
		muteItem's setState:(current application's NSControlStateValueOff)
	end if
	builtMenu's addItem:muteItem

	return builtMenu
end buildMenu

on addSessionItem(targetMenu, oneItem, originText, includeDevice)
	set kindText to safeString(oneItem's objectForKey:"kind", "unread")
	set sessionTitle to safeString(oneItem's objectForKey:"title", "Session")
	set deviceIdText to safeString(oneItem's objectForKey:"deviceId", "local")
	set deviceName to safeString(oneItem's objectForKey:"deviceName", localized("本机", "This Mac"))
	set wsText to safeString(oneItem's objectForKey:"workspace", "")
	set sessionIdText to safeString(oneItem's objectForKey:"sessionId", "")

	set symName to "checkmark.circle.fill"
	set symColor to current application's NSColor's systemGreenColor()
	if kindText is "failed" then
		set symName to "exclamationmark.circle.fill"
		set symColor to current application's NSColor's systemRedColor()
	else if kindText is "pending" then
		set symName to "questionmark.circle.fill"
		set symColor to current application's NSColor's systemOrangeColor()
	else if kindText is "running" then
		set symName to "arrow.triangle.2.circlepath.circle.fill"
		set symColor to current application's NSColor's systemBlueColor()
	end if

	set rowItem to current application's NSMenuItem's alloc()'s initWithTitle:sessionTitle action:"openSession:" keyEquivalent:""
	rowItem's setTarget:me
	rowItem's setEnabled:true
	set symImg to tintedSymbol(symName, symColor, kindText)
	if symImg is not missing value then rowItem's setImage:symImg

	set metaParts to {}
	if includeDevice then set end of metaParts to deviceName
	if wsText is not "" then set end of metaParts to wsText
	if (count of metaParts) > 0 then
		set AppleScript's text item delimiters to " · "
		set metaLine to metaParts as text
		set AppleScript's text item delimiters to ""
		rowItem's setToolTip:metaLine
	end if

	set payloadDict to current application's NSDictionary's dictionaryWithObjects:{deviceIdText, sessionIdText, originText} forKeys:{"deviceId", "sessionId", "origin"}
	rowItem's setRepresentedObject:payloadDict
	targetMenu's addItem:rowItem
end addSessionItem

on addDeviceRow(builtMenu, oneDevice, originText)
	set deviceIdText to safeString(oneDevice's objectForKey:"id", "local")
	set deviceName to safeString(oneDevice's objectForKey:"name", localized("本机", "This Mac"))
	set devFailed to safeInt(oneDevice, "failed")
	set devPending to safeInt(oneDevice, "pending")
	set devRunning to safeInt(oneDevice, "running")
	set devUnread to safeInt(oneDevice, "unread")
	set isStale to ((oneDevice's objectForKey:"stale")'s boolValue()) as boolean

	set detailParts to {}
	if devFailed > 0 then set end of detailParts to localized("失败 ", "Fail ") & (devFailed as text)
	if devPending > 0 then set end of detailParts to localized("待 ", "Wait ") & (devPending as text)
	if devRunning > 0 then set end of detailParts to localized("跑 ", "Run ") & (devRunning as text)
	if devUnread > 0 then set end of detailParts to localized("未读 ", "New ") & (devUnread as text)
	if isStale then set end of detailParts to localized("上次同步", "Last Known")
	if (count of detailParts) = 0 then set end of detailParts to localized("空闲", "Idle")
	set AppleScript's text item delimiters to " · "
	set detailText to detailParts as text
	set AppleScript's text item delimiters to ""

	set devItem to current application's NSMenuItem's alloc()'s initWithTitle:(deviceName & "  —  " & detailText) action:"openDevice:" keyEquivalent:""
	devItem's setTarget:me
	devItem's setEnabled:true
	set payloadDict to current application's NSDictionary's dictionaryWithObjects:{deviceIdText, originText} forKeys:{"deviceId", "origin"}
	devItem's setRepresentedObject:payloadDict

	set devItems to oneDevice's objectForKey:"items"
	if devItems is not missing value then
		if (devItems's |className|() as text) is not "NSNull" then
			set subCount to devItems's |count|() as integer
			if subCount > 0 then
				set subMenu to current application's NSMenu's alloc()'s initWithTitle:deviceName
				subMenu's setAutoenablesItems:false
				repeat with sIdx from 0 to subCount - 1
					addSessionItem(subMenu, devItems's objectAtIndex:sIdx, originText, false)
				end repeat
				devItem's setSubmenu:subMenu
			end if
		end if
	end if

	builtMenu's addItem:devItem
end addDeviceRow

on tintedSymbol(symbolName, nsColor, desc)
	try
		set sym to current application's NSImage's imageWithSystemSymbolName:symbolName accessibilityDescription:desc
		if sym is missing value then return missing value
		if nsColor is missing value then return sym
		set cfg to current application's NSImageSymbolConfiguration's configurationWithHierarchicalColor:nsColor
		return sym's imageWithSymbolConfiguration:cfg
	on error
		return missing value
	end try
end tintedSymbol

on addHeading(theMenu, theTitle)
	set headerItem to missing value
	try
		set headerItem to current application's NSMenuItem's sectionHeaderWithTitle:theTitle
	end try
	if headerItem is missing value then
		set fallbackItem to current application's NSMenuItem's alloc()'s initWithTitle:theTitle action:(missing value) keyEquivalent:""
		fallbackItem's setEnabled:false
		theMenu's addItem:fallbackItem
	else
		theMenu's addItem:headerItem
	end if
end addHeading

on safeString(rawVal, fallbackVal)
	if rawVal is missing value then return fallbackVal
	try
		if (rawVal's |className|() as text) is "NSNull" then return fallbackVal
		set s to rawVal as text
		if s is "" then return fallbackVal
		return s
	on error
		return fallbackVal
	end try
end safeString

on safeInt(dictObj, keyName)
	if dictObj is missing value then return 0
	try
		set v to dictObj's objectForKey:keyName
		if v is missing value then return 0
		if (v's |className|() as text) is "NSNull" then return 0
		return (v's integerValue()) as integer
	on error
		return 0
	end try
end safeInt

on localized(zhText, enText)
	if my isChinese then return zhText
	return enText
end localized

on notifyBatch(notifications)
	set nCount to notifications's |count|() as integer
	repeat with idx from 0 to nCount - 1
		set noteObj to notifications's objectAtIndex:idx
		set titleText to safeString(noteObj's objectForKey:"title", "DSH")
		set subtitleText to safeString(noteObj's objectForKey:"subtitle", "")
		set bodyText to safeString(noteObj's objectForKey:"body", "")
		set wantSound to ((noteObj's objectForKey:"sound")'s boolValue()) as boolean
		try
			if wantSound then
				if subtitleText is not "" then
					display notification bodyText with title titleText subtitle subtitleText sound name "Pop"
				else
					display notification bodyText with title titleText sound name "Pop"
				end if
			else
				if subtitleText is not "" then
					display notification bodyText with title titleText subtitle subtitleText
				else
					display notification bodyText with title titleText
				end if
			end if
		end try
	end repeat
end notifyBatch

on emitAction(actionDict)
	try
		set jsonData to current application's NSJSONSerialization's dataWithJSONObject:actionDict options:0 |error|:(missing value)
		if jsonData is missing value then return
		set mutableData to current application's NSMutableData's dataWithData:jsonData
		set nlData to (current application's NSString's stringWithString:linefeed)'s dataUsingEncoding:(current application's NSUTF8StringEncoding)
		mutableData's appendData:nlData
		outputHandle's writeData:mutableData
	end try
end emitAction

on activateDSH(originText)
	set activated to false
	try
		set runningApps to current application's NSWorkspace's sharedWorkspace()'s runningApplications()
		set appCount to runningApps's |count|() as integer
		repeat with idx from 0 to appCount - 1
			set oneApp to runningApps's objectAtIndex:idx
			set nameVal to safeString(oneApp's localizedName(), "")
			set bundleVal to safeString(oneApp's bundleIdentifier(), "")
			if (nameVal contains "DeepSeek") or (nameVal contains "DSH") or (bundleVal contains "deepseek") then
				oneApp's activateWithOptions:(current application's NSApplicationActivateIgnoringOtherApps)
				set activated to true
				exit repeat
			end if
		end repeat
	end try
	if (not activated) and (originText is not "") then
		try
			set targetURL to current application's NSURL's URLWithString:originText
			if targetURL is not missing value then
				current application's NSWorkspace's sharedWorkspace()'s openURL:targetURL
			end if
		end try
	end if
end activateDSH

on openSession:sender
	try
		set payload to sender's representedObject()
		set devId to safeString(payload's objectForKey:"deviceId", "local")
		set sessId to safeString(payload's objectForKey:"sessionId", "")
		set originText to safeString(payload's objectForKey:"origin", "")
		set actionDict to current application's NSDictionary's dictionaryWithObjects:{"openSession", devId, sessId} forKeys:{"action", "deviceId", "sessionId"}
		emitAction(actionDict)
		activateDSH(originText)
	end try
end openSession:

on openDevice:sender
	try
		set payload to sender's representedObject()
		set devId to safeString(payload's objectForKey:"deviceId", "local")
		set originText to safeString(payload's objectForKey:"origin", "")
		set actionDict to current application's NSDictionary's dictionaryWithObjects:{"openDevice", devId} forKeys:{"action", "deviceId"}
		emitAction(actionDict)
		activateDSH(originText)
	end try
end openDevice:

on markAllRead:sender
	try
		set actionDict to current application's NSDictionary's dictionaryWithObject:"markAllRead" forKey:"action"
		emitAction(actionDict)
	end try
end markAllRead:

on toggleMute:sender
	try
		set actionDict to current application's NSDictionary's dictionaryWithObject:"toggleMute" forKey:"action"
		emitAction(actionDict)
	end try
end toggleMute:

on openDSH:sender
	try
		set originText to safeString(sender's representedObject(), "")
		activateDSH(originText)
	end try
end openDSH:
