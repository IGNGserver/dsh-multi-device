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
property noteCenter : missing value
property pendingText : ""
property iconFile : ""
property isChinese : false
property titleBase : "DSH"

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
	if chunkText is missing value then return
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

on renderLine(lineText)
	set nsLine to current application's NSString's stringWithString:lineText
	set lineData to nsLine's dataUsingEncoding:(current application's NSUTF8StringEncoding)
	set parsedState to current application's NSJSONSerialization's JSONObjectWithData:lineData options:0 |error|:(missing value)
	if parsedState is missing value then return
	set menuOn to ((parsedState's objectForKey:"menu")'s boolValue()) as boolean
	set completedCount to (parsedState's objectForKey:"completed")'s integerValue() as integer
	set originText to ""
	set originValue to parsedState's objectForKey:"origin"
	if originValue is not missing value then
		if (originValue's |className|() as text) is not "NSNull" then set originText to originValue as text
	end if
	if menuOn then
		renderMenu(parsedState, originText)
	else if statusItem is not missing value then
		statusBar's removeStatusItem:statusItem
		set my statusItem to missing value
	end if
	if completedCount > 0 then notifyFinished(completedCount)
end renderLine

on renderMenu(parsedState, originText)
	if statusItem is missing value then
		set my statusItem to statusBar's statusItemWithLength:(current application's NSVariableStatusItemLength)
		set theButton to statusItem's button()
		if iconFile is not "" then
			set iconImage to current application's NSImage's alloc()'s initWithContentsOfFile:iconFile
			if iconImage is not missing value then
				if (iconImage's isValid()) as boolean then
					iconImage's setTemplate:true
					iconImage's setSize:{20, 20}
					theButton's setImage:iconImage
					theButton's setImagePosition:(current application's NSImageLeft)
					set my titleBase to ""
				end if
			end if
		end if
		theButton's setToolTip:(localized("DSH 任务", "DSH Tasks"))
	end if
	set devices to parsedState's objectForKey:"devices"
	set menuResult to buildMenu(devices, originText)
	set builtMenu to item 1 of menuResult
	set unreadCount to item 2 of menuResult
	statusItem's setMenu:builtMenu
	set buttonTitle to my titleBase
	if unreadCount > 0 then set buttonTitle to buttonTitle & " ✓"
	(statusItem's button())'s setTitle:buttonTitle
end renderMenu

on buildMenu(devices, originText)
	set builtMenu to current application's NSMenu's alloc()'s initWithTitle:"DSH"
	builtMenu's setAutoenablesItems:false
	set totalRunning to 0
	set totalPending to 0
	set totalUnread to 0
	set deviceCount to 0
	if devices is not missing value then
		set deviceCount to devices's |count|() as integer
		repeat with deviceIndex from 0 to deviceCount - 1
			set oneDevice to devices's objectAtIndex:deviceIndex
			set totalRunning to totalRunning + ((oneDevice's objectForKey:"running")'s integerValue())
			set totalPending to totalPending + ((oneDevice's objectForKey:"pending")'s integerValue())
			set totalUnread to totalUnread + ((oneDevice's objectForKey:"unread")'s integerValue())
		end repeat
	end if
	set runningText to localized("运行中", "Running")
	set pendingLabel to localized("需回复", "Needs Reply")
	set unreadLabel to localized("已结束，未读", "Finished, Unread")
	addHeading(builtMenu, localized("DSH 任务", "DSH Tasks"))
	addLabel(builtMenu, runningText & "  " & (totalRunning as text), "clock")
	addLabel(builtMenu, pendingLabel & "  " & (totalPending as text), "bubble.left")
	addLabel(builtMenu, unreadLabel & "  " & (totalUnread as text), "checkmark.circle")
	if deviceCount > 0 then
		builtMenu's addItem:(current application's NSMenuItem's separatorItem())
		addHeading(builtMenu, localized("设备", "Devices"))
		repeat with deviceIndex from 0 to deviceCount - 1
			set oneDevice to devices's objectAtIndex:deviceIndex
			set deviceName to missing value
			set nameValue to oneDevice's objectForKey:"name"
			if nameValue is not missing value then
				if (nameValue's |className|() as text) is not "NSNull" then set deviceName to nameValue as text
			end if
			if deviceName is missing value then set deviceName to localized("本机", "This Mac")
			set detailParts to {}
			set devRunning to (oneDevice's objectForKey:"running")'s integerValue() as integer
			set devPending to (oneDevice's objectForKey:"pending")'s integerValue() as integer
			set devUnread to (oneDevice's objectForKey:"unread")'s integerValue() as integer
			if devRunning > 0 then set end of detailParts to runningText & " " & (devRunning as text)
			if devPending > 0 then set end of detailParts to pendingLabel & " " & (devPending as text)
			if devUnread > 0 then set end of detailParts to unreadLabel & " " & (devUnread as text)
			if ((oneDevice's objectForKey:"stale")'s boolValue()) as boolean then set end of detailParts to localized("上次同步", "Last Known")
			if (count of detailParts) = 0 then set end of detailParts to localized("空闲", "Idle")
			set AppleScript's text item delimiters to " · "
			set detailText to detailParts as text
			set AppleScript's text item delimiters to ""
			addLabel(builtMenu, deviceName & "    " & detailText, missing value)
		end repeat
	end if
	if originText is not "" then
		builtMenu's addItem:(current application's NSMenuItem's separatorItem())
		set openItem to current application's NSMenuItem's alloc()'s initWithTitle:(localized("打开 DSH", "Open DSH")) action:"openDSH:" keyEquivalent:""
		openItem's setTarget:me
		openItem's setRepresentedObject:originText
		builtMenu's addItem:openItem
	end if
	return {builtMenu, totalUnread}
end buildMenu

on addLabel(theMenu, theTitle, symbolName)
	set rowItem to current application's NSMenuItem's alloc()'s initWithTitle:theTitle action:(missing value) keyEquivalent:""
	rowItem's setEnabled:false
	if symbolName is not missing value then
		set symbolImage to current application's NSImage's imageWithSystemSymbolName:symbolName accessibilityDescription:theTitle
		if symbolImage is not missing value then rowItem's setImage:symbolImage
	end if
	theMenu's addItem:rowItem
end addLabel

on addHeading(theMenu, theTitle)
	set headerItem to missing value
	try
		set headerItem to current application's NSMenuItem's sectionHeaderWithTitle:theTitle
	end try
	if headerItem is missing value then
		addLabel(theMenu, theTitle, missing value)
	else
		theMenu's addItem:headerItem
	end if
end addHeading

on localized(zhText, enText)
	if my isChinese then return zhText
	return enText
end localized

on notifyFinished(finishedCount)
	if my isChinese then
		set messageText to (finishedCount as text) & " 个任务已结束"
	else if finishedCount = 1 then
		set messageText to "1 task finished"
	else
		set messageText to (finishedCount as text) & " tasks finished"
	end if
	try
		display notification messageText with title "DSH"
	end try
end notifyFinished

on openDSH:sender
	try
		set originText to sender's representedObject() as text
		set targetURL to current application's NSURL's URLWithString:originText
		if targetURL is not missing value then
			current application's NSWorkspace's sharedWorkspace()'s openURL:targetURL
		end if
	end try
end openDSH:
