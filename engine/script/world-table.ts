// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Every world and utils function's signature, in index order (the index the
// module's routine calls with), and the constant tables every state gets.
// Read from MUSHclient 5.07's source (Copyright Nick Gammon), with the nine
// functions of Fiendish's MUSHclient.

import type { WorldSignature } from "../api/world.ts";
import { xterm256 } from "../net/colours.ts";
import { parseSignature } from "./signature-text.ts";
import { COLOUR_NAMES } from "./xml/tables.ts";

/** One function per line, in the notation signature-text.ts reads. */
const SIGNATURE_LINES = `
utils.activatenotepad(s!)
utils.appendtonotepad(s!, s!, b?=false)
utils.callbackslist()
utils.choose(s!, s!?="MUSHclient", _, _)
utils.colourcube(n!)
utils.directorypicker(s!?="", s!?="")
utils.edit_distance(s!, s!) <
utils.editbox(s!, s!?="MUSHclient", s!?="", s!?="", n!?=9, _)
utils.filepicker(s!?="", s!?="", s!?="", _, b?=false)
utils.filterpicker(_, s!?="Filter", s!?="", b?=false, _, _)
utils.fontpicker(s!?="", n!?=10, n!?=0)
utils.functionargs()
utils.functionlist()
utils.getfontfamilies()
utils.glyph_available(s!, n!)
utils.info()
utils.infotypes()
utils.inputbox(s!, s!?="MUSHclient", s!?="", s!?="", n!?=9, _)
utils.listbox(s!, s!?="MUSHclient", _, _)
utils.menufontsize(n!?=0)
utils.metaphone(s!, n!?=4) <
utils.msgbox(s!, s!?="MUSHclient", s!?="ok", s!?="!", n!?=1)
utils.multilistbox(s!, s!?="MUSHclient", _, _)
utils.reload_global_prefs()
utils.sendtofront(s!)
utils.setbackgroundcolour(n!?=0)
utils.shellexecute(s!, s!?="", s!?="", s!?="open", n!?=1)
utils.showdebugstatus(b?=true)
utils.spellcheckdialog(s!, _)
utils.timer()
utils.umsgbox(s!, s!?="MUSHclient", s!?="ok", s!?="!", n!?=1)
utils.utf8convert(s!)
utils.utf8decode(sW!)
utils.utf8encode(each a)
utils.utf8sub(sW!, n!i, n!i?=-1)
utils.utf8valid(sW!)
utils.xmlread(sW!)
world.ANSI(each n)
world.Accelerator(s, s) <
world.AcceleratorList()
world.AcceleratorTo(s, s, n) <
world.Activate()
world.ActivateClient()
world.ActivateNotepad(s)
world.AddAlias(s, s, s, n, s?="") <
world.AddFont(s)
world.AddMapperComment(s)
world.AddSpellCheckWord(s, s, s?="") <
world.AddTimer(sN, n, n, n, s, n, s?="") <
world.AddToMapper(s, s?="") <
world.AddTrigger(s, s, s, n, n, n, s, s?="") <
world.AddTriggerEx(sN, s, s, n, n, n, s, s, n, n?=100) <
world.AdjustColour(n, n) <
world.AnsiNote(concat)
world.AppendToNotepad(s, concat) <
world.ArrayClear(s)
world.ArrayCount()
world.ArrayCreate(s)
world.ArrayDelete(s)
world.ArrayDeleteKey(s, s) <
world.ArrayExists(s)
world.ArrayExport(s, s?=",") <
world.ArrayExportKeys(s, s?=",") <
world.ArrayGet(s, s) <
world.ArrayGetFirstKey(s)
world.ArrayGetLastKey(s)
world.ArrayImport(s, a, a) @1,3,2
world.ArrayKeyExists(s, s) <
world.ArrayList(s)
world.ArrayListAll()
world.ArrayListKeys(s)
world.ArrayListValues(s)
world.ArraySet(s, s, s) <
world.ArraySize(s)
world.Base64Decode(s)
world.Base64Encode(s, b?=false) <
world.BlendPixel(n, n, n, n?=1) <
world.Bookmark(n, b?=true) <
world.BroadcastPlugin(n, s?="") <
world.CallPlugin(sN, s, _, rest@3)
world.ChangeDir(s)
world.ChatAcceptCalls(n?=4050)
world.ChatCall(s, n?=4050) <
world.ChatCallzChat(s, n?=4050) <
world.ChatDisconnect(n)
world.ChatDisconnectAll()
world.ChatEverybody(s, b?=false) <
world.ChatGetID(s)
world.ChatGroup(s, s, b?=false) <
world.ChatID(n, s, b?=false) <
world.ChatMessage(n, n, s?="") <
world.ChatNameChange(s)
world.ChatNote(n, s?="") <
world.ChatPasteEverybody()
world.ChatPasteText(n)
world.ChatPeekConnections(n)
world.ChatPersonal(s, s, b?=false) <
world.ChatPing(n)
world.ChatRequestConnections(n)
world.ChatSendFile(n, s?="") <
world.ChatStopAcceptingCalls()
world.ChatStopFileTransfer(n)
world.CloseLog()
world.CloseNotepad(s, b?=false) <
world.ColourNameToRGB(s)
world.ColourNote(groups(s?="", s?="", s)<)
world.ColourTell(groups(s?="", s?="", s)<)
world.Connect()
world.CreateGUID()
world.DatabaseChanges(s)
world.DatabaseClose(s)
world.DatabaseColumnName(s, n) <
world.DatabaseColumnNames(s)
world.DatabaseColumnText(s, n)
world.DatabaseColumnType(s, n) <
world.DatabaseColumnValue(s, n)
world.DatabaseColumnValues(s)
world.DatabaseColumns(s)
world.DatabaseError(s)
world.DatabaseExec(s, s) <
world.DatabaseFinalize(s)
world.DatabaseGetField(s, s)
world.DatabaseInfo(s, n) <
world.DatabaseLastInsertRowid(s)
world.DatabaseList()
world.DatabaseOpen(s, s, n?=6) <
world.DatabasePrepare(s, s) <
world.DatabaseReset(s)
world.DatabaseStep(s)
world.DatabaseTotalChanges(s)
world.Debug(s?="")
world.DeleteAlias(s)
world.DeleteAliasGroup(s)
world.DeleteAllMapItems()
world.DeleteCommandHistory()
world.DeleteGroup(s)
world.DeleteLastMapItem()
world.DeleteLines(n)
world.DeleteOutput()
world.DeleteTemporaryAliases()
world.DeleteTemporaryTimers()
world.DeleteTemporaryTriggers()
world.DeleteTimer(sN)
world.DeleteTimerGroup(s)
world.DeleteTrigger(s)
world.DeleteTriggerGroup(s)
world.DeleteVariable(sN)
world.DiscardQueue()
world.Disconnect()
world.DoAfter(n, s) <
world.DoAfterNote(n, s) <
world.DoAfterSpecial(n, s, n) <
world.DoAfterSpeedWalk(n, s) <
world.DoCommand(s)
world.EditDistance(s, s) <
world.EnableAlias(s, b?=true) <
world.EnableAliasGroup(s, b?=true) <
world.EnableGroup(s, b?=true) <
world.EnableMapping(b?=true)
world.EnablePlugin(sN, b?=true) <
world.EnableTimer(sN, b?=true) <
world.EnableTimerGroup(s, b?=true) <
world.EnableTrigger(sN, b?=true) <
world.EnableTriggerGroup(s, b?=true) <
world.ErrorDesc(n)
world.EvaluateSpeedwalk(s)
world.Execute(s)
world.ExportXML(n, s) <
world.FilterPixel(n, n, n) <
world.FixupEscapeSequences(s)
world.FixupHTML(s)
world.FlashIcon()
world.FlushLog()
world.GenerateName()
world.GetAlias(s)
world.GetAliasInfo(s, n) <
world.GetAliasList()
world.GetAliasOption(s, s) <
world.GetAliasWildcard(s, s) <
world.GetAlphaOption(s)
world.GetAlphaOptionList()
world.GetBoldColour(n)
world.GetChatInfo(n, n) <
world.GetChatList()
world.GetChatOption(n, s) <
world.GetClipboard()
world.GetCommand()
world.GetCommandList(n)
world.GetConnectDuration()
world.GetCurrentValue(s)
world.GetCustomColourBackground(n)
world.GetCustomColourName(n)
world.GetCustomColourText(n)
world.GetDefaultValue(s)
world.GetDeviceCaps(n)
world.GetEchoInput()
world.GetEntity(s)
world.GetFrame()
world.GetGlobalOption(s)
world.GetGlobalOptionList()
world.GetHostAddress(s)
world.GetHostName(s)
world.GetInfo(n)
world.GetInternalCommandsList()
world.GetLineCount()
world.GetLineInfo(n, n?=0)
world.GetLinesInBufferCount()
world.GetLoadedValue(s)
world.GetLogInput()
world.GetLogNotes()
world.GetLogOutput()
world.GetMainWindowPosition(b?=false)
world.GetMapColour(n)
world.GetMapping()
world.GetMappingCount()
world.GetMappingItem(n)
world.GetMappingString()
world.GetNormalColour(n)
world.GetNoteColour()
world.GetNoteColourBack()
world.GetNoteColourFore()
world.GetNoteStyle()
world.GetNotepadLength(s)
world.GetNotepadList(b?=false)
world.GetNotepadText(s)
world.GetNotepadWindowPosition(s)
world.GetNotes()
world.GetOption(s)
world.GetOptionList()
world.GetPluginAliasInfo(s, s, n) <
world.GetPluginAliasList(s)
world.GetPluginAliasOption(s, s, s) <
world.GetPluginID()
world.GetPluginInfo(sN, n) <
world.GetPluginList()
world.GetPluginName()
world.GetPluginTimerInfo(s, s, n) <
world.GetPluginTimerList(s)
world.GetPluginTimerOption(s, s, s) <
world.GetPluginTriggerInfo(s, s, n) <
world.GetPluginTriggerList(s)
world.GetPluginTriggerOption(s, s, s) <
world.GetPluginVariable(sN, sN) <
world.GetPluginVariableList(s)
world.GetQueue()
world.GetReceivedBytes()
world.GetRecentLines(n)
world.GetRemoveMapReverses()
world.GetScriptTime()
world.GetSelectionEndColumn()
world.GetSelectionEndLine()
world.GetSelectionStartColumn()
world.GetSelectionStartLine()
world.GetSentBytes()
world.GetSoundStatus(n)
world.GetSpeedWalkDelay()
world.GetStyleInfo(n, n?=0, n?=0)
world.GetSysColor(n)
world.GetSystemMetrics(n)
world.GetTimer(s)
world.GetTimerInfo(s, n) <
world.GetTimerList()
world.GetTimerOption(s, s) <
world.GetTrace()
world.GetTrigger(s)
world.GetTriggerInfo(s, n) <
world.GetTriggerList()
world.GetTriggerOption(s, s) <
world.GetTriggerWildcard(s, s) <
world.GetUdpPort(n, n) <
world.GetUniqueID()
world.GetUniqueNumber()
world.GetVariable(sN)
world.GetVariableList()
world.GetWorld(s)
world.GetWorldById(s)
world.GetWorldID()
world.GetWorldIdList()
world.GetWorldList()
world.GetWorldWindowPosition(n?=1, b?=false, b?=false)
world.GetXMLEntity(s)
world.Hash(s)
world.Help(s?="")
world.Hyperlink(s, s, s, s, s, b?=false, b?=false) <
world.ImportXML(s)
world.Info(concat)
world.InfoBackground(s)
world.InfoClear()
world.InfoColour(s)
world.InfoFont(s, n, n) <
world.IsAlias(s)
world.IsConnected()
world.IsLogOpen()
world.IsPluginInstalled(sN)
world.IsTimer(s)
world.IsTrigger(s)
world.LoadPlugin(s)
world.LogSend(concat)
world.MakeRegularExpression(s)
world.MapColour(n, n) <
world.MapColourList()
world.Menu(s, s?="") <
world.Metaphone(s, n?=4) <
world.MoveMainWindow(n, n, n, n) <
world.MoveNotepadWindow(s, n, n, n, n) <
world.MoveWorldWindow(n, n, n, n, n?=1) <
world.MtRand()
world.MtSrand(a)
world.Note(concat)
world.NoteColourName(s, s) <
world.NoteColourRGB(n, n) <
world.NoteHr()
world.NoteStyle(n)
world.NotepadColour(s, s, s) <
world.NotepadFont(s, s, n, n, n?=0) <
world.NotepadReadOnly(s, b?=true) <
world.NotepadSaveMethod(s, n) <
world.Open(s)
world.OpenBrowser(s)
world.OpenLog(s, b?=false) <
world.PasteCommand(s)
world.Pause(b?=true)
world.PickColour(n)
world.PlaySound(n, s?="", b?=false, n?=0, n?=0) <
world.PlaySoundMemory(n, sW!, b?=false, n?=0, n?=0) @2,5,4,3,1
world.PluginSupports(s, s) <
world.PushCommand()
world.Queue(s, b?=true) <
world.RGBColourToName(n)
world.ReadNamesFile(s)
world.Redraw()
world.ReloadPlugin(s)
world.RemoveBacktracks(s)
world.Repaint()
world.Replace(s, s, s, b?=true) <
world.ReplaceNotepad(s, concat) <
world.Reset()
world.ResetIP()
world.ResetStatusTime()
world.ResetTimer(s)
world.ResetTimers()
world.ReverseSpeedwalk(s)
world.Save(a, b?=false) <
world.SaveNotepad(s, s, b?=false) <
world.SaveState()
world.SelectCommand()
world.Send(concat)
world.SendImmediate(concat)
world.SendNoEcho(concat)
world.SendPkt(a)
world.SendPush(concat)
world.SendSpecial(s, b?=false, b?=false, b?=false, b?=false) <
world.SendToNotepad(s, concat) <
world.SetAliasOption(s, s, a) <
world.SetAlphaOption(s, s) <
world.SetBackgroundColour(n)
world.SetBackgroundImage(s, n) <
world.SetBoldColour(n, n) <
world.SetChanged(b?=true)
world.SetChatOption(n, s, a) <
world.SetClipboard(concat)
world.SetCommand(s)
world.SetCommandSelection(n, n) <
world.SetCommandWindowHeight(n)
world.SetCursor(n?=0)
world.SetCustomColourBackground(n, n) <
world.SetCustomColourName(n, s) <
world.SetCustomColourText(n, n) <
world.SetEchoInput(b?=true)
world.SetEntity(s, s?="") <
world.SetForegroundImage(s, n) <
world.SetFrameBackgroundColour(n)
world.SetInputFont(s, n, n, n?=0) <
world.SetLogInput(b?=true)
world.SetLogNotes(b?=true)
world.SetLogOutput(b?=true)
world.SetMainTitle(concat)
world.SetMapping(b?=true)
world.SetNormalColour(n, n) <
world.SetNoteColour(n)
world.SetNoteColourBack(n)
world.SetNoteColourFore(n)
world.SetNotes(s)
world.SetOption(s, a) <
world.SetOutputFont(s, n) <
world.SetRemoveMapReverses(n)
world.SetScroll(n, b?=true) <
world.SetSelection(n, n, n, n) <
world.SetSpeedWalkDelay(n)
world.SetStatus(concat)
world.SetTimerOption(s, s, a) <
world.SetTitle(concat)
world.SetToolBarPosition(n, b?=false, n, n, n) <
world.SetTrace(b?=true)
world.SetTriggerOption(s, s, a) <
world.SetUnseenLines(n)
world.SetVariable(sN, s) <
world.SetWorldWindowStatus(n)
world.ShiftTabCompleteItem(s)
world.ShowInfoBar(b?=true)
world.Simulate(concat)
world.Sound(s)
world.SpellCheck(s)
world.SpellCheckCommand(n?=-1, n?=-1) <
world.SpellCheckDlg(s)
world.StopEvaluatingTriggers(b?=false)
world.StopSound(n?=0)
world.StripANSI(s)
world.Tell(concat)
world.TextRectangle(n, n, n, n, n, n, n, n, n) <
world.TraceOut(concat)
world.TranslateDebug(s?="")
world.TranslateGerman(s)
world.Transparency(n, n) <
world.Trim(s)
world.UdpListen(s, n, s) <
world.UdpPortList()
world.UdpSend(s, n, s) <
world.UnloadPlugin(s)
world.Version()
world.WindowAddHotspot(sN, sN, n, n, n, n, s?="", s?="", s?="", s?="", s?="", s?="", n?=0, n?=0) <
world.WindowArc(s, n, n, n, n, n, n, n, n, n, n, n) <
world.WindowBezier(s, s, n, n, n) <
world.WindowBlendImage(sN, sN, n, n, n, n, n, n?=1, n?=0, n?=0, n?=0, n?=0) <
world.WindowCircleOp(sN, n, n, n, n, n, n, n, n, n, n?=0, n?=0, n?=0, n?=0, n?=0) <
world.WindowCreate(sN, n, n, n, n, n, n, n) <
world.WindowCreateImage(s, s, n, n, n, n, n, n, n, n) <
world.WindowDelete(sN)
world.WindowDeleteAllHotspots(s)
world.WindowDeleteHotspot(sN, sN) <
world.WindowDragHandler(sN, sN, s?="", s?="", n?=0) <
world.WindowDrawImage(sN, sN, n, n, n, n, n?=1, n?=0, n?=0, n?=0, n?=0) <
world.WindowDrawImageAlpha(s, s, n, n, n, n, n?=1, n?=0, n?=0, n?, n?) <
world.WindowFilter(sN, n, n, n, n, n, n) <
world.WindowFont(sN, sN, s, n, b?=false, b?=false, b?=false, b?=false, n?=1, n?=0) <
world.WindowFontInfo(sN, sN, n) <
world.WindowFontList(s)
world.WindowGetImageAlpha(s, s, n, n, n, n, n?=0, n?=0) <
world.WindowGetPixel(s, n, n) <
world.WindowGradient(s, n, n, n, n, n, n, n) <
world.WindowHotspotInfo(sN, sN, n) <
world.WindowHotspotList(s)
world.WindowHotspotTooltip(s, s, s) <
world.WindowImageFromWindow(sN, sN, sN) <
world.WindowImageInfo(sN, sN, n) <
world.WindowImageList(s)
world.WindowImageOp(s, n, n, n, n, n, n, n, n, n, s, n?=0, n?=0) <
world.WindowInfo(sN, n) <
world.WindowLine(sN, n, n, n, n, n, n, n) <
world.WindowList()
world.WindowLoadImage(sN, sN, s) <
world.WindowLoadImageMemory(s, s, sW!, b?=false) @3,4,2,1
world.WindowMenu(sN, n, n, s) <
world.WindowMergeImageAlpha(s, s, s, n, n, n, n, n, n?=1, n?=0, n?=0, n?=0, n?=0) <
world.WindowMoveHotspot(sN, sN, n, n, n, n) <
world.WindowPolygon(s, s, n, n, n, n, n?=0, b?=false, b?=false) <
world.WindowPosition(sN, n, n, n, n) <
world.WindowRectOp(sN, n, n, n, n, n, n, n?=0) <
world.WindowResize(sN, n, n, n) <
world.WindowScrollwheelHandler(s, s, s?="") <
world.WindowSetPixel(s, n, n, n) <
world.WindowSetZOrder(s, n) <
world.WindowShow(sN, b?=true) <
world.WindowText(sN, sN, s, n, n, n, n, n, b?=false) <
world.WindowTextWidth(sN, sN, s, b?=false) <
world.WindowTransformImage(s, s, n, n, n, n, n, n, n) <
world.WindowWrite(sN, s) <
world.WorldAddress()
world.WorldName()
world.WorldPort()
world.WriteLog(concat)
world.BufferedRepaint(n?=0.1)
world.GetCommandCursorLine()
world.GetCommandCursorPosition()
world.GetCommandLineStarts()
world.GetCommandWindowDesiredHeight(n)
world.RestoreAccelerator(s)
world.SetBufferedRepaintPaused(b?=false)
world.SetCommandWindowAutoResizeSuppressed(b?=false)
world.SetCommandWindowWidth(n)
`;

export const WORLD_SIGNATURES: readonly WorldSignature[] = SIGNATURE_LINES.trim()
  .split("\n")
  .map(parseSignature);

/** Functions implemented in C inside the module (lua_compress.c), not bound. */
export const WORLD_IN_MODULE: readonly string[] = [
  "utils.base64decode",
  "utils.base64encode",
  "utils.compress",
  "utils.decompress",
  "utils.fromhex",
  "utils.hash",
  "utils.md5",
  "utils.readdir",
  "utils.sha256",
  "utils.split",
  "utils.tohex",
];

/** name -> [key, value] pairs (numbers or strings; strings are ASCII). */
export const WORLD_CONSTANTS: readonly (readonly [
  string,
  readonly (readonly [string | number, string | number])[],
])[] = [
  [
    "trigger_flag",
    [
      ["Enabled", 1],
      ["OmitFromLog", 2],
      ["OmitFromOutput", 4],
      ["KeepEvaluating", 8],
      ["IgnoreCase", 16],
      ["RegularExpression", 32],
      ["ExpandVariables", 512],
      ["Replace", 1024],
      ["LowercaseWildcard", 2048],
      ["Temporary", 16384],
      ["OneShot", 32768],
    ],
  ],
  [
    "alias_flag",
    [
      ["Enabled", 1],
      ["KeepEvaluating", 8],
      ["IgnoreAliasCase", 32],
      ["OmitFromLogFile", 64],
      ["RegularExpression", 128],
      ["ExpandVariables", 512],
      ["Replace", 1024],
      ["AliasSpeedWalk", 2048],
      ["AliasQueue", 4096],
      ["AliasMenu", 8192],
      ["Temporary", 16384],
      ["OneShot", 32768],
    ],
  ],
  [
    "timer_flag",
    [
      ["Enabled", 1],
      ["AtTime", 2],
      ["OneShot", 4],
      ["TimerSpeedWalk", 8],
      ["TimerNote", 16],
      ["ActiveWhenClosed", 32],
      ["Replace", 1024],
      ["Temporary", 16384],
    ],
  ],
  [
    "custom_colour",
    [
      ["NoChange", -1],
      ["Custom1", 0],
      ["Custom2", 1],
      ["Custom3", 2],
      ["Custom4", 3],
      ["Custom5", 4],
      ["Custom6", 5],
      ["Custom7", 6],
      ["Custom8", 7],
      ["Custom9", 8],
      ["Custom10", 9],
      ["Custom11", 10],
      ["Custom12", 11],
      ["Custom13", 12],
      ["Custom14", 13],
      ["Custom15", 14],
      ["Custom16", 15],
      ["CustomOther", 16],
    ],
  ],
  [
    "error_code",
    [
      ["eOK", 0],
      ["eWorldOpen", 30001],
      ["eWorldClosed", 30002],
      ["eNoNameSpecified", 30003],
      ["eCannotPlaySound", 30004],
      ["eTriggerNotFound", 30005],
      ["eTriggerAlreadyExists", 30006],
      ["eTriggerCannotBeEmpty", 30007],
      ["eInvalidObjectLabel", 30008],
      ["eScriptNameNotLocated", 30009],
      ["eAliasNotFound", 30010],
      ["eAliasAlreadyExists", 30011],
      ["eAliasCannotBeEmpty", 30012],
      ["eCouldNotOpenFile", 30013],
      ["eLogFileNotOpen", 30014],
      ["eLogFileAlreadyOpen", 30015],
      ["eLogFileBadWrite", 30016],
      ["eTimerNotFound", 30017],
      ["eTimerAlreadyExists", 30018],
      ["eVariableNotFound", 30019],
      ["eCommandNotEmpty", 30020],
      ["eBadRegularExpression", 30021],
      ["eTimeInvalid", 30022],
      ["eBadMapItem", 30023],
      ["eNoMapItems", 30024],
      ["eUnknownOption", 30025],
      ["eOptionOutOfRange", 30026],
      ["eTriggerSequenceOutOfRange", 30027],
      ["eTriggerSendToInvalid", 30028],
      ["eTriggerLabelNotSpecified", 30029],
      ["ePluginFileNotFound", 30030],
      ["eProblemsLoadingPlugin", 30031],
      ["ePluginCannotSetOption", 30032],
      ["ePluginCannotGetOption", 30033],
      ["eNoSuchPlugin", 30034],
      ["eNotAPlugin", 30035],
      ["eNoSuchRoutine", 30036],
      ["ePluginDoesNotSaveState", 30037],
      ["ePluginCouldNotSaveState", 30037],
      ["ePluginDisabled", 30039],
      ["eErrorCallingPluginRoutine", 30040],
      ["eCommandsNestedTooDeeply", 30041],
      ["eCannotCreateChatSocket", 30042],
      ["eCannotLookupDomainName", 30043],
      ["eNoChatConnections", 30044],
      ["eChatPersonNotFound", 30045],
      ["eBadParameter", 30046],
      ["eChatAlreadyListening", 30047],
      ["eChatIDNotFound", 30048],
      ["eChatAlreadyConnected", 30049],
      ["eClipboardEmpty", 30050],
      ["eFileNotFound", 30051],
      ["eAlreadyTransferringFile", 30052],
      ["eNotTransferringFile", 30053],
      ["eNoSuchCommand", 30054],
      ["eArrayAlreadyExists", 30055],
      ["eArrayDoesNotExist", 30056],
      ["eArrayNotEvenNumberOfValues", 30057],
      ["eImportedWithDuplicates", 30058],
      ["eBadDelimiter", 30059],
      ["eSetReplacingExistingValue", 30060],
      ["eKeyDoesNotExist", 30061],
      ["eCannotImport", 30062],
      ["eItemInUse", 30063],
      ["eSpellCheckNotActive", 30064],
      ["eCannotAddFont", 30065],
      ["ePenStyleNotValid", 30066],
      ["eUnableToLoadImage", 30067],
      ["eImageNotInstalled", 30068],
      ["eInvalidNumberOfPoints", 30069],
      ["eInvalidPoint", 30070],
      ["eHotspotPluginChanged", 30071],
      ["eHotspotNotInstalled", 30072],
      ["eNoSuchWindow", 30073],
      ["eBrushStyleNotValid", 30074],
    ],
  ],
  [
    "error_desc",
    [
      [0, "No error"],
      [30001, "The world is already open"],
      [30002, "The world is closed, this action cannot be performed"],
      [30003, "No name has been specified where one is required"],
      [30004, "The sound file could not be played"],
      [30005, "The specified trigger name does not exist"],
      [30006, "Attempt to add a trigger that already exists"],
      [30007, 'The trigger "match" string cannot be empty'],
      [30008, "The name of this object is invalid"],
      [30009, "Script name is not in the script file"],
      [30010, "The specified alias name does not exist"],
      [30011, "Attempt to add a alias that already exists"],
      [30012, 'The alias "match" string cannot be empty'],
      [30013, "Unable to open requested file"],
      [30014, "Log file was not open"],
      [30015, "Log file was already open"],
      [30016, "Bad write to log file"],
      [30017, "The specified timer name does not exist"],
      [30018, "Attempt to add a timer that already exists"],
      [30019, "Attempt to delete a variable that does not exist"],
      [30020, "Attempt to use SetCommand with a non-empty command window"],
      [30021, "Bad regular expression syntax"],
      [30022, "Time given to AddTimer is invalid"],
      [30023, "Direction given to AddToMapper is invalid"],
      [30024, "No items in mapper"],
      [30025, "Option name not found"],
      [30026, "New value for option is out of range"],
      [30027, "Trigger sequence value invalid"],
      [30028, "Where to send trigger text to is invalid"],
      [30029, "Trigger label not specified/invalid for 'send to variable'"],
      [30030, "File name specified for plugin not found"],
      [30031, "There was a parsing or other problem loading the plugin"],
      [30032, "Plugin is not allowed to set this option"],
      [30033, "Plugin is not allowed to get this option"],
      [30034, "Requested plugin is not installed"],
      [30035, "Only a plugin can do this"],
      [30036, "Plugin does not support that subroutine (subroutine not in script)"],
      [30037, "Plugin could not save state (eg. no state directory)"],
      [30039, "Plugin is currently disabled"],
      [30040, "Could not call plugin routine"],
      [30041, 'Calls to "Execute" nested too deeply'],
      [30042, "Unable to create socket for chat connection"],
      [30043, "Unable to do DNS (domain name) lookup for chat connection"],
      [30044, "No chat connections open"],
      [30045, "Requested chat person not connected"],
      [30046, "General problem with a parameter to a script call"],
      [30047, "Already listening for incoming chats"],
      [30048, "Chat session with that ID not found"],
      [30049, "Already connected to that server/port"],
      [30050, "Cannot get (text from the) clipboard"],
      [30051, "Cannot open the specified file"],
      [30052, "Already transferring a file"],
      [30053, "Not transferring a file"],
      [30054, "There is not a command of that name"],
      [30055, "That array already exists"],
      [30056, "That array does not exist"],
      [30057, "Values to be imported into array are not in pairs"],
      [30058, "Import succeeded, however some values were overwritten"],
      [30059, "Import/export delimiter must be a single character, other than backslash"],
      [30060, "Array element set, existing value overwritten"],
      [30061, "Array key does not exist"],
      [30062, "Cannot import because cannot find unused temporary character"],
      [30063, "Cannot delete trigger/alias/timer because it is executing a script"],
      [30064, "Spell checker is not active"],
      [30065, "Cannot create requested font"],
      [30066, "Invalid settings for pen parameter"],
      [30067, "Bitmap image could not be loaded"],
      [30068, "Image has not been loaded into window"],
      [30069, "Number of points supplied is incorrect"],
      [30070, "Point is not numeric"],
      [30071, "Hotspot processing must all be in same plugin"],
      [30072, "Hotspot has not been defined for this window"],
      [30073, "Requested miniwindow does not exist"],
      [30074, "Invalid settings for brush parameter"],
    ],
  ],
  [
    "sendto",
    [
      ["world", 0],
      ["command", 1],
      ["output", 2],
      ["status", 3],
      ["notepad", 4],
      ["notepadappend", 5],
      ["logfile", 6],
      ["notepadreplace", 7],
      ["commandqueue", 8],
      ["variable", 9],
      ["execute", 10],
      ["speedwalk", 11],
      ["script", 12],
      ["immediate", 13],
      ["scriptafteromit", 14],
    ],
  ],
  [
    "miniwin",
    [
      ["pos_stretch_to_view", 0],
      ["pos_stretch_to_view_with_aspect", 1],
      ["pos_stretch_to_owner", 2],
      ["pos_stretch_to_owner_with_aspect", 3],
      ["pos_top_left", 4],
      ["pos_top_center", 5],
      ["pos_top_right", 6],
      ["pos_center_right", 7],
      ["pos_bottom_right", 8],
      ["pos_bottom_center", 9],
      ["pos_bottom_left", 10],
      ["pos_center_left", 11],
      ["pos_center_all", 12],
      ["pos_tile", 13],
      ["create_underneath", 1],
      ["create_absolute_location", 2],
      ["create_transparent", 4],
      ["create_ignore_mouse", 8],
      ["create_keep_hotspots", 16],
      ["pen_solid", 0],
      ["pen_dash", 1],
      ["pen_dot", 2],
      ["pen_dash_dot", 3],
      ["pen_dash_dot_dot", 4],
      ["pen_null", 5],
      ["pen_inside_frame", 6],
      ["pen_endcap_round", 0],
      ["pen_endcap_square", 256],
      ["pen_endcap_flat", 512],
      ["pen_join_round", 0],
      ["pen_join_bevel", 4096],
      ["pen_join_miter", 8192],
      ["brush_solid", 0],
      ["brush_null", 1],
      ["brush_hatch_horizontal", 2],
      ["brush_hatch_vertical", 3],
      ["brush_hatch_forwards_diagonal", 4],
      ["brush_hatch_backwards_diagonal", 5],
      ["brush_hatch_cross", 6],
      ["brush_hatch_cross_diagonal", 7],
      ["brush_fine_pattern", 8],
      ["brush_medium_pattern", 9],
      ["brush_coarse_pattern", 10],
      ["brush_waves_horizontal", 11],
      ["brush_waves_vertical", 12],
      ["rect_frame", 1],
      ["rect_fill", 2],
      ["rect_invert", 3],
      ["rect_3d_rect", 4],
      ["rect_draw_edge", 5],
      ["rect_flood_fill_border", 6],
      ["rect_flood_fill_surface", 7],
      ["rect_edge_raised", 5],
      ["rect_edge_etched", 6],
      ["rect_edge_bump", 9],
      ["rect_edge_sunken", 10],
      ["rect_edge_at_top_left", 3],
      ["rect_edge_at_top_right", 6],
      ["rect_edge_at_bottom_left", 9],
      ["rect_edge_at_bottom_right", 12],
      ["rect_edge_at_all", 15],
      ["rect_diagonal_end_top_left", 19],
      ["rect_diagonal_end_top_right", 22],
      ["rect_diagonal_end_bottom_left", 25],
      ["rect_diagonal_end_bottom_right", 28],
      ["rect_option_fill_middle", 2048],
      ["rect_option_softer_buttons", 4096],
      ["rect_option_flat_borders", 16384],
      ["rect_option_monochrom_borders", 32768],
      ["circle_ellipse", 1],
      ["circle_rectangle", 2],
      ["circle_round_rectangle", 3],
      ["circle_chord", 4],
      ["circle_pie", 5],
      ["gradient_horizontal", 1],
      ["gradient_vertical", 2],
      ["gradient_texture", 3],
      ["font_charset_ansi", 0],
      ["font_charset_default", 1],
      ["font_charset_symbol", 2],
      ["font_family_any", 0],
      ["font_family_roman", 16],
      ["font_family_swiss", 32],
      ["font_family_modern", 48],
      ["font_family_script", 64],
      ["font_family_decorative", 80],
      ["font_pitch_default", 0],
      ["font_pitch_fixed", 1],
      ["font_pitch_variable", 2],
      ["font_pitch_monospaced", 8],
      ["font_truetype", 4],
      ["image_copy", 1],
      ["image_stretch", 2],
      ["image_transparent_copy", 3],
      ["image_fill_ellipse", 1],
      ["image_fill_rectangle", 2],
      ["image_fill_round_fill_rectangle", 3],
      ["filter_noise", 1],
      ["filter_monochrome_noise", 2],
      ["filter_blur", 3],
      ["filter_sharpen", 4],
      ["filter_find_edges", 5],
      ["filter_emboss", 6],
      ["filter_brightness", 7],
      ["filter_contrast", 8],
      ["filter_gamma", 9],
      ["filter_red_brightness", 10],
      ["filter_red_contrast", 11],
      ["filter_red_gamma", 12],
      ["filter_green_brightness", 13],
      ["filter_green_contrast", 14],
      ["filter_green_gamma", 15],
      ["filter_blue_brightness", 16],
      ["filter_blue_contrast", 17],
      ["filter_blue_gamma", 18],
      ["filter_grayscale", 19],
      ["filter_normal_grayscale", 20],
      ["filter_brightness_multiply", 21],
      ["filter_red_brightness_multiply", 22],
      ["filter_green_brightness_multiply", 23],
      ["filter_blue_brightness_multiply", 24],
      ["filter_lesser_blur", 25],
      ["filter_minor_blur", 26],
      ["filter_average", 27],
      ["blend_normal", 1],
      ["blend_average", 2],
      ["blend_interpolate", 3],
      ["blend_dissolve", 4],
      ["blend_darken", 5],
      ["blend_multiply", 6],
      ["blend_colour_burn", 7],
      ["blend_linear_burn", 8],
      ["blend_inverse_colour_burn", 9],
      ["blend_subtract", 10],
      ["blend_lighten", 11],
      ["blend_screen", 12],
      ["blend_colour_dodge", 13],
      ["blend_linear_dodge", 14],
      ["blend_inverse_colour_dodge", 15],
      ["blend_add", 16],
      ["blend_overlay", 17],
      ["blend_soft_light", 18],
      ["blend_hard_light", 19],
      ["blend_vivid_light", 20],
      ["blend_linear_light", 21],
      ["blend_pin_light", 22],
      ["blend_hard_mix", 23],
      ["blend_difference", 24],
      ["blend_exclusion", 25],
      ["blend_reflect", 26],
      ["blend_glow", 27],
      ["blend_freeze", 28],
      ["blend_heat", 29],
      ["blend_negation", 30],
      ["blend_phoenix", 31],
      ["blend_stamp", 32],
      ["blend_xor", 33],
      ["blend_and", 34],
      ["blend_or", 35],
      ["blend_red", 36],
      ["blend_green", 37],
      ["blend_blue", 38],
      ["blend_yellow", 39],
      ["blend_cyan", 40],
      ["blend_magenta", 41],
      ["blend_green_limited_by_red", 42],
      ["blend_green_limited_by_blue", 43],
      ["blend_green_limited_by_average_of_red_and_blue", 44],
      ["blend_blue_limited_by_red", 45],
      ["blend_blue_limited_by_green", 46],
      ["blend_blue_limited_by_average_of_red_and_green", 47],
      ["blend_red_limited_by_green", 48],
      ["blend_red_limited_by_blue", 49],
      ["blend_red_limited_by_average_of_green_and_blue", 50],
      ["blend_red_only", 51],
      ["blend_green_only", 52],
      ["blend_blue_only", 53],
      ["blend_discard_red", 54],
      ["blend_discard_green", 55],
      ["blend_discard_blue", 56],
      ["blend_all_red", 57],
      ["blend_all_green", 58],
      ["blend_all_blue", 59],
      ["blend_hue_mode", 60],
      ["blend_saturation_mode", 61],
      ["blend_colour_mode", 62],
      ["blend_luminance_mode", 63],
      ["blend_hsl", 64],
      ["cursor_none", -1],
      ["cursor_arrow", 0],
      ["cursor_hand", 1],
      ["cursor_ibeam", 2],
      ["cursor_plus", 3],
      ["cursor_wait", 4],
      ["cursor_up", 5],
      ["cursor_nw_se_arrow", 6],
      ["cursor_ne_sw_arrow", 7],
      ["cursor_ew_arrow", 8],
      ["cursor_ns_arrow", 9],
      ["cursor_both_arrow", 10],
      ["cursor_x", 11],
      ["cursor_help", 12],
      ["hotspot_report_all_mouseovers", 1],
      ["hotspot_got_shift", 1],
      ["hotspot_got_control", 2],
      ["hotspot_got_alt", 4],
      ["hotspot_got_lh_mouse", 16],
      ["hotspot_got_rh_mouse", 32],
      ["hotspot_got_dbl_click", 64],
      ["hotspot_got_not_first", 128],
      ["hotspot_got_middle_mouse", 512],
      ["merge_straight", 0],
      ["merge_transparent", 1],
      ["drag_got_shift", 1],
      ["drag_got_control", 2],
      ["drag_got_alt", 4],
      ["wheel_got_shift", 1],
      ["wheel_got_control", 2],
      ["wheel_got_alt", 4],
      ["wheel_scroll_back", 256],
    ],
  ],
  ["colour_names", COLOUR_NAMES],
  // The 256-color table as a new world has it, by index.
  ["extended_colours", xterm256().map((colour, index) => [index, colour] as const)],
];
