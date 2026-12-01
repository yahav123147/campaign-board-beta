# Standalone compatibility check. Generated file: do not edit.
# Only reads system information and installs nothing.
# Run: powershell.exe -NoProfile -ExecutionPolicy Bypass -File <path to this file>
if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {
    # Generated from $Messages['mark.red'], $Messages['win.managed.locked'], $Messages['verdict.fail'].
    Write-Output "$([char]55357)$([char]56628)$([char]32)$([char]1492)$([char]1502)$([char]1495)$([char]1513)$([char]1489)$([char]32)$([char]1502)$([char]1504)$([char]1493)$([char]1492)$([char]1500)$([char]32)$([char]1506)$([char]1500)$([char]32)$([char]1497)$([char]1491)$([char]1497)$([char]32)$([char]1488)$([char]1512)$([char]1490)$([char]1493)$([char]1503)$([char]32)$([char]1513)$([char]1502)$([char]1490)$([char]1489)$([char]1497)$([char]1500)$([char]32)$([char]1492)$([char]1512)$([char]1510)$([char]1492)$([char]32)$([char]1513)$([char]1500)$([char]32)$([char]1514)$([char]1493)$([char]1499)$([char]1504)$([char]1493)$([char]1514)$([char]46)$([char]32)$([char]1489)$([char]1502)$([char]1495)$([char]1513)$([char]1489)$([char]32)$([char]1499)$([char]1494)$([char]1492)$([char]32)$([char]1488)$([char]1497)$([char]32)$([char]1488)$([char]1508)$([char]1513)$([char]1512)$([char]32)$([char]1500)$([char]1492)$([char]1514)$([char]1511)$([char]1497)$([char]1503)$([char]32)$([char]1488)$([char]1514)$([char]32)$([char]1492)$([char]1489)$([char]1493)$([char]1512)$([char]1491)"
    Write-Output "$([char]1492)$([char]1502)$([char]1495)$([char]1513)$([char]1489)$([char]32)$([char]1500)$([char]1488)$([char]32)$([char]1502)$([char]1514)$([char]1488)$([char]1497)$([char]1501)$([char]32)$([char]1499)$([char]1512)$([char]1490)$([char]1506)$([char]44)$([char]32)$([char]1493)$([char]1500)$([char]1499)$([char]1503)$([char]32)$([char]1500)$([char]1488)$([char]32)$([char]1499)$([char]1491)$([char]1488)$([char]1497)$([char]32)$([char]1500)$([char]1508)$([char]1514)$([char]1493)$([char]1495)$([char]32)$([char]1488)$([char]1514)$([char]32)$([char]1513)$([char]1497)$([char]1506)$([char]1493)$([char]1512)$([char]32)$([char]1492)$([char]1492)$([char]1514)$([char]1511)$([char]1504)$([char]1492)$([char]46)$([char]32)$([char]1492)$([char]1513)$([char]1493)$([char]1512)$([char]1493)$([char]1514)$([char]32)$([char]1489)$([char]1488)$([char]1491)$([char]1493)$([char]1501)$([char]32)$([char]1488)$([char]1493)$([char]1502)$([char]1512)$([char]1493)$([char]1514)$([char]32)$([char]1502)$([char]1492)$([char]32)$([char]1495)$([char]1505)$([char]1512)$([char]46)"
    Write-Output '@@board step=check status=fail code=CHECK_LOCKED'
    exit 20
}
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$originalOutputEncoding = $null
try { $originalOutputEncoding = [Console]::OutputEncoding; [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch {}
$Rules = @{}
$Messages = @{}
$Rules['ciRunner.requiresRunnerEnvironment'] = 'github-hosted'
$Rules['ciRunner.softens'] = 'windows-version memory disk'
$Rules['ciRunner.variable'] = 'CAMPAIGN_BOARD_CI_RUNNER'
$Rules['claude.minVersion'] = '2.1.0'
$Rules['claude.requiredSubscriptionType'] = 'max'
$Rules['mac.chips'] = 'arm64 x86_64'
$Rules['mac.minFreeDiskGB'] = '15'
$Rules['mac.minVersion'] = '13.5'
$Rules['memory.minGB'] = '8'
$Rules['memory.recommendedGB'] = '16'
$Rules['memory.toleranceGB'] = '0.5'
$Rules['schema'] = '1'
$Rules['windows.architectures'] = 'x64'
$Rules['windows.minBuild'] = '22000'
$Rules['windows.minFreeDiskGB'] = '25'
$Messages['check.ci_suffix'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('ICjXnteX16nXkSDXkdeT15nXp9eUINeQ15XXmNeV157XmNeZLCDXnNeQINeX15XXodedKQ=='))
$Messages['check.nothing_installed'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15TXkdeT15nXp9eUINeo16cg16fXldeo15DXqiDXoNeq15XXoNeZ150g157XlNee15fXqdeRLiDXlNeZ15Ag15zXkCDXnteq16fXmdeg15Qg15XXnNeQINee16nXoNeUINeb15zXldedLg=='))
$Messages['check.platform_mac'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('16HXldeSINeU157Xl9ep15Eg157XqteQ15nXnSDXnNeR15PXmden15Q='))
$Messages['check.platform_windows'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('16HXldeSINeU157Xl9ep15Eg157XqteQ15nXnSDXnNeR15PXmden15Q='))
$Messages['check.root'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15TXkdeT15nXp9eUINeo16bXlCDXkdeU16jXqdeQ15XXqiDXnteg15TXnCDXntec15DXldeqLiDXpteo15nXmiDXnNeU16jXmdelINeQ15XXqteUINeb157Xqdeq157XqSDXlNeo15LXmdecINep15zXmi4='))
$Messages['check.title'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15HXk9eZ16fXqiDXlNeq15DXnteUINec15HXldeo15Mg15TXp9ee16TXmdeZ16DXmded'))
$Messages['check.wrong_platform_mac'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15TXp9eV15HXpSDXlNeW15Qg157XmdeV16LXkyDXnNee16cuINeR157Xl9ep15EgV2luZG93cyDXpteo15nXmiDXkNeqINeU157Xqdek15gg16nXnCBXaW5kb3dzLg=='))
$Messages['check.wrong_platform_windows'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15TXp9eV15HXpSDXlNeW15Qg157XmdeV16LXkyDXnC1XaW5kb3dzLiDXkdee16cg16bXqNeZ15og15DXqiDXlNee16nXpNeYINep15wg15TXntenLg=='))
$Messages['claude.missing'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15zXkCDXntem15DXqteZINeQ16ogQ2xhdWRlIENvZGUg15HXqdeV16jXqiDXlNek16fXldeT15QuINeU15TXqten16DXlCDXqteY16TXnCDXkdeW15Q='))
$Messages['claude.ok'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('Q2xhdWRlIENvZGUge3ZlcnNpb259OiDXnteV16rXp9ef'))
$Messages['claude.old'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('Q2xhdWRlIENvZGUge3ZlcnNpb259OiDXmdep158g157Xk9eZLiDXpteo15nXmiDXnNei15PXm9efINec15LXqNeh15Qge21pbn0g15DXlSDXl9eT16nXlCDXmdeV16rXqA=='))
$Messages['claude.unknown'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15zXkCDXlNem15zXl9eq15kg15zXp9eo15XXkCDXkNeqINeU15LXqNeh15Qg16nXnCBDbGF1ZGUgQ29kZQ=='))
$Messages['disk.fail'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('157Xp9eV150g16TXoNeV15kge2difSBHQjog157XoteYINee15PXmS4g16bXqNeZ15og15zXpNeX15XXqiB7bWlufSBHQiDXpNeg15XXmdeZ150='))
$Messages['disk.ok'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('157Xp9eV150g16TXoNeV15kge2difSBHQjog157Xodek15nXpw=='))
$Messages['disk.unknown'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15zXkCDXlNem15zXl9eq15kg15zXkdeT15XXpyDXm9ee15Qg157Xp9eV150g16TXoNeV15kg15nXqQ=='))
$Messages['mac.chip.apple'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('157XoteR15MgQXBwbGU6INee16rXkNeZ150='))
$Messages['mac.chip.intel'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('157XoteR15MgSW50ZWw6INee16rXkNeZ150='))
$Messages['mac.chip.unknown'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15zXkCDXlNem15zXl9eq15kg15zXlteU15XXqiDXkNeqINeh15XXkiDXlNee16LXkdeT'))
$Messages['mac.version.fail'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15LXqNeh16ogbWFjT1Mge3ZlcnNpb259OiDXmdep16DXlCDXnteT15kuINem16jXmdeaIG1hY09TIHttaW59INeQ15Ug15fXk9ep15Qg15nXldeq16g='))
$Messages['mac.version.ok'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15LXqNeh16ogbWFjT1Mge3ZlcnNpb259OiDXnteq15DXmdee15Q='))
$Messages['mac.version.unknown'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15zXkCDXlNem15zXl9eq15kg15zXp9eo15XXkCDXkNeqINeS16jXodeqIG1hY09T'))
$Messages['mark.green'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('8J+fog=='))
$Messages['mark.red'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('8J+UtA=='))
$Messages['mark.yellow'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('8J+foQ=='))
$Messages['memory.fail'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15bXmdeb16jXldefIHtnYn0gR0I6INee16LXmCDXnteT15kuINem16jXmdeaINec16TXl9eV16oge21pbn0gR0I='))
$Messages['memory.ok'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15bXmdeb16jXldefIHtnYn0gR0I6INee16rXkNeZ150='))
$Messages['memory.unknown'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15zXkCDXlNem15zXl9eq15kg15zXp9eo15XXkCDXm9ee15Qg15bXmdeb16jXldefINeZ16kg15HXnteX16nXkQ=='))
$Messages['memory.warn'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15bXmdeb16jXldefIHtnYn0gR0I6INee16HXpNeZ16csINeQ15HXnCDXnteV157XnNelIHtyZWNvbW1lbmRlZH0gR0IuINeR15bXntefINeo15nXpteUINeb15PXkNeZINec16HXkteV16gg16rXldeb16DXldeqINeQ15fXqNeV16o='))
$Messages['net.blocked'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15TXkNeq16gge2hvc3R9INeX16HXldedINeQ15Ug15zXkCDXltee15nXnyDXnteU157Xl9ep15Eg15TXlteULCDXldeU15TXqten16DXlCDXpteo15nXm9eUINeQ15XXqteV'))
$Messages['net.filtered'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15nXqSDXodeZ16DXldefINeQ15nXoNeY16jXoNeYINeR157Xl9ep15EgKNeb157XlSDXoNeY16TXqNeZKS4g15TXlNeq16fXoNeUINeZ15XXk9ei16og15zXoteR15XXkyDXkNeZ16rXlQ=='))
$Messages['net.offline'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15DXmdefINeX15nXkdeV16gg15zXkNeZ16DXmNeo16DXmC4g16bXqNeZ15og15fXmdeR15XXqCDXm9eT15kg15zXkdeT15XXpyDXldec15TXqten15nXnw=='))
$Messages['net.ok'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15fXmdeR15XXqCDXnNeQ15nXoNeY16jXoNeYOiDXm9ecINeU15DXqteo15nXnSDXqdeU15TXqten16DXlCDXpteo15nXm9eUINeW157Xmdeg15nXnQ=='))
$Messages['net.unknown'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15zXkCDXlNem15zXl9eq15kg15zXkdeT15XXpyDXkNeqINeU15fXmdeR15XXqCDXnNeQ15nXoNeY16jXoNeY'))
$Messages['net.untrusted'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15nXqSDXodeZ16DXldefINeQ15nXoNeY16jXoNeYLCDXkNeR15wg15TXkNeZ16nXldeoINep15wg15fXkdeo16og15TXodeZ16DXldefINec15Ag157Xldeq16fXnyDXkdee15fXqdeRLCDXkNeVINep15TXqdei15XXnyDXkdee15fXqdeRINec15Ag157Xm9eV15XXny4g16bXqNeZ15og15zXkdeT15XXpyDXkNeqINeU16nXoteV158g15XXnNeU16rXp9eZ158g15DXqiDXlNeQ15nXqdeV16gg16nXnCDXl9eR16jXqiDXlNeh15nXoNeV158sINeV15DXliDXnNeU157XqdeZ15o='))
$Messages['tier.max'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('157XoNeV15kgQ2xhdWRlIE1heDog157XqteQ15nXnQ=='))
$Messages['tier.not_logged_in'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('Q2xhdWRlIENvZGUg15zXkCDXnteX15XXkdeoINec15fXqdeR15XXny4g15XXk9eQINep15nXqSDXnNeaINee16DXldeZIE1heA=='))
$Messages['tier.other'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15TXnteg15XXmSDXqdec15og15EtQ2xhdWRlINeU15XXkCB7dGllcn0uINeU15HXldeo15Mg16bXqNeZ15og157XoNeV15kgTWF4'))
$Messages['tier.unknown'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15zXkCDXlNem15zXl9eq15kg15zXkdeT15XXpyDXkNeqINeh15XXkiDXlNee16DXldeZINep15zXmiDXkS1DbGF1ZGUuINeV15PXkCDXqdeZ16kg15zXmiDXnteg15XXmSBNYXg='))
$Messages['verdict.fail'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15TXnteX16nXkSDXnNeQINee16rXkNeZ150g15vXqNeS16IsINeV15zXm9efINec15Ag15vXk9eQ15kg15zXpNeq15XXlyDXkNeqINep15nXoteV16gg15TXlNeq16fXoNeULiDXlNep15XXqNeV16og15HXkNeT15XXnSDXkNeV157XqNeV16og157XlCDXl9eh16gu'))
$Messages['verdict.notes'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15TXnteX16nXkSDXnteq15DXmdedINec15HXldeo15Mg15TXp9ee16TXmdeZ16DXmdedLiDXm9eT15DXmSDXnNen16jXldeQINeQ16og15TXqdeV16jXldeqINeR16bXlNeV15Eu'))
$Messages['verdict.ok'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15TXnteX16nXkSDXnteq15DXmdedINec15HXldeo15Mg15TXp9ee16TXmdeZ16DXmdedLg=='))
$Messages['win.admin.ok'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15DXpNep16gg15zXkNep16gg15HXnteX16nXkSDXlNeW15Qg15TXqNem15Qg15vXnteg15TXnDog157XqteQ15nXnQ=='))
$Messages['win.admin.unknown'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15zXkCDXlNem15zXl9eq15kg15zXkdeT15XXpyDXkNedINeQ16TXqdeoINec15DXqdeoINeR157Xl9ep15Eg15TXlteUINeU16jXpteUINeb157XoNeU15w='))
$Messages['win.admin.warn'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15TXntep16rXntepINep15zXmiDXlNeV15Ag15zXkCDXnteg15TXnCDXlNee15fXqdeRLiDXkdeT16jXmiDXm9ec15wsINeb15PXmSDXnNeU16rXp9eZ158g15DXqiDXlNeR15XXqNeTINem16jXmdeaINec15TXmdeb16DXoSDXnNeV15XXmdeg15PXldehINei150g157Xqdeq157XqSDXqdeU15XXkCDXnteg15TXnCDXlNee15fXqdeRLCDXkNeVINec15HXp9epINee157XmSDXqdee16DXlNecINeQ16og15TXnteX16nXkSDXnNeU16TXldeaINeQ16og15TXntep16rXntepINep15zXmiDXnNee16DXlNecINeV15DXliDXnNeU16TXoteZ15wg157Xl9eT16kg15DXqiDXlNee15fXqdeRLiDXodeZ16HXnteUINep15wg157XoNeU15wg15DXl9eoINec15Ag157Xodek15nXp9eU'))
$Messages['win.arch.arm'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15TXnteX16nXkSDXkdeg15XXmSDXotecINee16LXkdeTIEFSTS4g15EtV2luZG93cyDXlNeR15XXqNeTINei15XXkdeTINeo16cg16LXnCDXntei15HXkyBJbnRlbCDXkNeVIEFNRA=='))
$Messages['win.arch.ok'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('157XoteR15MgSW50ZWwg15DXlSBBTUQ6INee16rXkNeZ150='))
$Messages['win.arch.unknown'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15zXkCDXlNem15zXl9eq15kg15zXlteU15XXqiDXkNeqINeh15XXkiDXlNee16LXkdeT'))
$Messages['win.managed.locked'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15TXnteX16nXkSDXnteg15XXlNecINei15wg15nXk9eZINeQ16jXkteV158g16nXnteS15HXmdecINeU16jXpteUINep15wg16rXldeb16DXldeqLiDXkdee15fXqdeRINeb15bXlCDXkNeZINeQ16TXqdeoINec15TXqten15nXnyDXkNeqINeU15HXldeo15M='))
$Messages['win.managed.ok'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('157Xl9ep15Eg16TXqNeY15k6INee16rXkNeZ150='))
$Messages['win.managed.unknown'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15zXkCDXlNem15zXl9eq15kg15zXkdeT15XXpyDXkNedINeQ16jXkteV158g157XoNeU15wg15DXqiDXlNee15fXqdeR'))
$Messages['win.managed.warn'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('16DXqNeQ15Qg16nXlteUINee15fXqdeRINep15wg16LXkdeV15PXlCDXqdeQ16jXkteV158g157XoNeU15wuINeZ15nXqteb158g16nXlNeQ16jXkteV158g15nXl9eh15XXnSDXkNeqINeU15TXqten16DXlA=='))
$Messages['win.sandbox_user.fail'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('Q2xhdWRlIENvZGUg157XqNeZ16Ug16TXp9eV15PXldeqINeb157Xqdeq157XqSDXkNeX16gg15HXnteX16nXkS4g16bXqNeZ15og15zXm9eR15XXqiDXkNeqINee16bXkSDXlNeU15LXkdec15Qg16nXnCBDbGF1ZGUgQ29kZSDXnNeW157XnyDXlNeU16rXp9eg15QuINeQ16TXqdeoINec15HXp9epINeeLUNsYXVkZSBDb2RlINec15TXqNeQ15XXqiDXnNeaINeQ15nXpNeUINee15vXkdeZ150g15DXldeq15Ug15HXlNeS15PXqNeV16og16nXnNeV'))
$Messages['win.sandbox_user.ok'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15TXpNen15XXk9eV16og16jXpteV16og15vXntep16rXntepINep15zXmjog157XqteQ15nXnQ=='))
$Messages['win.sandbox_user.unknown'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15zXkCDXlNem15zXl9eq15kg15zXkdeT15XXpyDXkNedIENsYXVkZSBDb2RlINee16jXmdelINek16fXldeT15XXqiDXm9ee16nXqtee16kg16nXnNea'))
$Messages['win.version.ok'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('V2luZG93cyAxMTog157XqteQ15nXnQ=='))
$Messages['win.version.old'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('V2luZG93cyAxMCDXkNeVINeZ16nXnyDXmdeV16rXqDog15TXkdeV16jXkyDXoteV15HXkyDXqNenINei15wgV2luZG93cyAxMQ=='))
$Messages['win.version.server'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15bXlSDXkteo16HXqiDXqdeo16og16nXnCBXaW5kb3dzLiDXlNeR15XXqNeTINei15XXkdeTINeo16cg16LXnCBXaW5kb3dzIDExINeo15LXmdec'))
$Messages['win.version.unknown'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15zXkCDXlNem15zXl9eq15kg15zXp9eo15XXkCDXkNeqINeS16jXodeqIFdpbmRvd3M='))
$Messages['win.virt.off'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15nXm9eV15zXqiDXnteV15HXoNeZ16og16nXnCDXlNee15fXqdeRINep15TXkdeV16jXkyDXpteo15nXmiDXm9eR15XXmdeUINeR15TXkteT16jXldeqINeU157Xl9ep15EuINem16jXmdeaINec15TXk9ec15nXpyDXkNeV16rXlCDXnNek16DXmSDXlNeU16rXp9eg15Q='))
$Messages['win.virt.ok'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15nXm9eV15zXqiDXnteV15HXoNeZ16og16nXnCDXlNee15fXqdeRINep15TXkdeV16jXkyDXpteo15nXmiDXpNei15nXnNeUOiDXnteq15DXmded'))
$Messages['win.virt.unknown'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15zXkCDXlNem15zXl9eq15kg15zXkdeT15XXpyDXkNeqINeU15nXm9eV15zXqiDXlNee15XXkdeg15nXqiDXqdecINeU157Xl9ep15Eg16nXlNeR15XXqNeTINem16jXmdeaLiDXlNeU16rXp9eg15Qg16rXkdeT15XXpyDXqdeV15E='))
$Messages['win.wsl.blocked'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('Q2xhdWRlIENvZGUg15zXkCDXnteQ16TXqdeoINec15TXpNei15nXnCDXkNeqINeb15zXmSDXlNeU16jXpteUINep15wg15TXkdeV16jXky4g16bXqNeZ15og15zXkNep16gg15zXlSDXkNeqINeW15Qg15zXltee158g15TXlNeq16fXoNeU'))
$Messages['win.wsl.ok'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15DXpNep16gg15zXlNek16LXmdecINeQ16og15vXnNeZINeU15TXqNem15Qg16nXnCDXlNeR15XXqNeTOiDXnteq15DXmded'))
$Messages['win.wsl.policy'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15TXkNeo15LXldefINep157XoNeU15wg15DXqiDXlNee15fXqdeRINeX15XXodedINeQ16og15vXnNeZINeU15TXqNem15Qg16nXnCDXlNeR15XXqNeTLiDXkdee15fXqdeRINeb15bXlCDXkNeZINeQ16TXqdeoINec15TXqten15nXnyDXkNeqINeU15HXldeo15M='))
$Messages['win.wsl.unknown'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('15zXkCDXlNem15zXl9eq15kg15zXkdeT15XXpyDXkNedINeQ16TXqdeoINec15TXpNei15nXnCDXkNeqINeb15zXmSDXlNeU16jXpteUINep15wg15TXkdeV16jXkw=='))
$Endpoints = @('api.anthropic.com', 'cdn.playwright.dev', 'claude.ai', 'downloads.claude.ai', 'files.pythonhosted.org', 'github.com', 'nodejs.org', 'objects.githubusercontent.com', 'playwright.download.prss.microsoft.com', 'pypi.org', 'raw.githubusercontent.com', 'registry.npmjs.org', 'release-assets.githubusercontent.com', 'releases.ubuntu.com', 'storage.googleapis.com')
$MozillaRoots = @{}
$MozillaKeyIds = @{}
$MozillaRoots['018e13f0772532cf809bd1b17281867283fc48c6e13be9c69812854a490c1b05'] = $true
$MozillaKeyIds['c151455059ab3ee72c5afa2022120780887c116a'] = $true
$MozillaRoots['02bdf96e2a45dd9bf18fc7e1dbdf21a0379ba3c9c2610344cfd8d606fec1ed81'] = $true
$MozillaKeyIds['375da69a7432c2c2f9c7a6151059b8e4fde5b86d'] = $true
$MozillaRoots['02ed0eb28c14da45165c566791700d6451d7fb56f0b2ab1d3b8eb070e56edff5'] = $true
$MozillaKeyIds['b763e71add8de908a65583a4e06a504165114249'] = $true
$MozillaRoots['0376ab1d54c5f9803ce4b2e201a0ee7eef7b57b636e8a93c9b8d4860c96f5fa7'] = $true
$MozillaKeyIds['9d93c6538b5ecaaf3f9f1e0fe59995bc24f6948f'] = $true
$MozillaRoots['0552e6f83fdf65e8fa9670e666df28a4e21340b510cbe52566f97c4fb94b2bd1'] = $true
$MozillaKeyIds['6790f0d6deb518d546297e5cabf89e08bc649510'] = $true
$MozillaRoots['06c08d7dafd876971eb1124fe67f847ec0c7a158d3ea53cbe940e2ea9791f4c3'] = $true
$MozillaKeyIds['b80791795c06f446fd7b59ca5a2691a7452bf853'] = $true
$MozillaRoots['08170d1aa36453901a2f959245e347db0c8d37abaabc56b81aa100dc958970db'] = $true
$MozillaKeyIds['7f100116373aa428e450f8a4f7ec6b32b6fee98b'] = $true
$MozillaRoots['0a81ec5a929777f145904af38d5d509f66b5e2c58fcdb531058b0e17f3f0b41b'] = $true
$MozillaKeyIds['071fd2e79cdac26ea240b4b07a50105074c4c8bd'] = $true
$MozillaRoots['0c2cd63df7806fa399ede809116b575bf87989f06518f9808c860503178baf66'] = $true
$MozillaKeyIds['0b58e58bc64c1537a440a930a921be47365a56ff'] = $true
$MozillaRoots['11437cda7bb45e41365f45b39a38986b0de00def348e0c7bb0873633800bc38b'] = $true
$MozillaKeyIds['8e0762c050ddc6190600467404f7f3ae7d754d30'] = $true
$MozillaRoots['125609aa301da0a249b97a8239cb6a34216f44dcac9f3954b14292f2e8c8608f'] = $true
$MozillaKeyIds['fea1e0701e2a0339525a42be5c91857a18aa4db5'] = $true
$MozillaRoots['1793927a0614549789adce2f8f34f7f0b66d0f3ae3a3b84d21ec15dbba4fadc7'] = $true
$MozillaKeyIds['7571a7194819bc9d9dea4147df94c4487799d379'] = $true
$MozillaRoots['179fbc148a3dd00fd24ea13458cc43bfa7f59c8182d783a513f6ebec100c8924'] = $true
$MozillaKeyIds['3de629489bea07ca21444a26de6eded283d09f59'] = $true
$MozillaRoots['18ce6cfe7bf14e60b2e347b8dfe868cb31d02ebb3ada271569f50343b46db3a4'] = $true
$MozillaKeyIds['abb6dbd7069e37ac3086079170c79cc419b178c0'] = $true
$MozillaRoots['18f1fc7f205df8adddeb7fe007dd57e3af375a9c4d8d73546bf4f1fed1e18d35'] = $true
$MozillaKeyIds['f2c013e082433efbee2f673296355cdbb8cb02d0'] = $true
$MozillaRoots['193144f431e0fddb740717d4de926a571133884b4360d30e272913cbe660ce41'] = $true
$MozillaKeyIds['6f8e628b9343b0e140f6a7c3fdf10fb80f1538a5'] = $true
$MozillaRoots['1ba5b2aa8c65401a82960118f80bec4f62304d83cec4713a19c39c011ea46db4'] = $true
$MozillaKeyIds['b00cf04c30f405580248fd33e552af4b84e36652'] = $true
$MozillaRoots['22a2c1f7bded704cc1e701b5f408c310880fe956b5de2a4a44f99c873a25a7c8'] = $true
$MozillaKeyIds['5bca5ee5ded281aacda82d6451b6d9729b97e64f'] = $true
$MozillaRoots['242b69742fcb1e5b2abf98898b94572187544e5b4d9911786573621f6a74b82c'] = $true
$MozillaKeyIds['72ace43379aa4587f6fdac1d9ed6c72f86d82439'] = $true
$MozillaRoots['2530cc8e98321502bad96f9b1fba1b099e2d299e0f4548bb914f363bc0d4531f'] = $true
$MozillaKeyIds['1d1c650ea8f2257bb491cfe4b1b1e6bd55746c05'] = $true
$MozillaRoots['2cabeafe37d06ca22aba7391c0033d25982952c453647349763a3ab5ad6ccf69'] = $true
$MozillaKeyIds['ae6c05a39313e2a2e7e2d71cd6c7f07fc86753a0'] = $true
$MozillaRoots['2ce1cb0bf9d2f9e102993fbe215152c3b2dd0cabde1c68e5319b839154dbb7f5'] = $true
$MozillaKeyIds['7c0c321fa7d9307fc47d68a362a8a1ceab075b27'] = $true
$MozillaRoots['2e44102ab58cb85419451c8e19d9acf3662cafbc614b6a53960a30f7d0e2eb41'] = $true
$MozillaKeyIds['069a9b1f537df1f5a4c8d3863ea17359b4f74421'] = $true
$MozillaRoots['2e7bf16cc22485a7bbe2aa8696750761b0ae39be3b2fe9d0cc6d4ef73491425c'] = $true
$MozillaKeyIds['f960bbd4e3d534f6b8f5068025a773db4669a89e'] = $true
$MozillaRoots['2ffb7f813bbbb3c89ab4e8162d0f16d71509a830cc9d73c262e5140875d1ad4a'] = $true
$MozillaKeyIds['e61875ffef60de84a4f546c7de4a55e3323679f5'] = $true
$MozillaRoots['30d0895a9a448a262091635522d1f52010b5867acae12c78ef958fd4f4389f2f'] = $true
$MozillaKeyIds['e371e09ed8a742d9db71916b9493ebc3a3d114a3'] = $true
$MozillaRoots['30fbba2c32238e2a98547af97931e550428b9b3f1c8eeb6633dcfa86c5b27dd3'] = $true
$MozillaKeyIds['9839cdbed8b28cf7b2abe1ad24af7b7ca1db1fcf'] = $true
$MozillaRoots['31ad6648f8104138c738f39ea4320133393e3a18cc02296ef97c2ac9ef6731d0'] = $true
$MozillaKeyIds['b3db48a4f9a1c5d8ae3641cc1163696229bc4bc6'] = $true
$MozillaRoots['3417bb06cc6007da1b961c920b8ab4ce3fad820e4aa30b9acbc4a74ebdcebc65'] = $true
$MozillaKeyIds['82d1857330e73504d38e0292fbe5a4d1c421e8cd'] = $true
$MozillaRoots['349dfa4058c5e263123b398ae795573c4e1313c83fe68f93556cd5e8031b3c7d'] = $true
$MozillaKeyIds['804cd6eb74ff4936a3d5d8fcb53ec56af0941d8c'] = $true
$MozillaRoots['34d8a73ee208d9bcdb0d956520934b4e40e69482596e8b6f73c8426b010a6f48'] = $true
$MozillaKeyIds['c1f126baa02dae8581cfd3f12a12bdb80a67fdbc'] = $true
$MozillaRoots['358df39d764af9e1b766e9c972df352ee15cfac227af6ad1d70e8e4a6edcba02'] = $true
$MozillaKeyIds['c8cb997270520cf8e6beb20457292acf4210ed35'] = $true
$MozillaRoots['371a00dc0533b3721a7eeb40e8419e70799d2b0a0f2c1d80693165f7cec4ad75'] = $true
$MozillaKeyIds['51331ced3640af17d325cd6968f2af4e233eb341'] = $true
$MozillaRoots['3c5f81fea5fab82c64bfa2eaecafcde8e077fc8620a7cae537163df36edbf378'] = $true
$MozillaKeyIds['cb0fc6df4243cc3dcbb54823a11a7aa62abb3468'] = $true
$MozillaRoots['3e9099b5015e8f486c00bcea9d111ee721faba355a89bcf1df69561e3dc6325c'] = $true
$MozillaKeyIds['45eba2aff492cb82312d518ba7a7219df36dc80f'] = $true
$MozillaRoots['3f034bb5704d44b2d08545a02057de93ebf3905fce721acbc730c06ddaee904e'] = $true
$MozillaKeyIds['5734f374cf044bd525e6f140b62c4cd92de9a0ad'] = $true
$MozillaRoots['3f63bb2814be174ec8b6439cf08d6d56f0b7c405883a5648a334424d6b3ec558'] = $true
$MozillaKeyIds['9d8561147cc1626f9768e44f3740e1ade00d5637'] = $true
$MozillaRoots['3f99cc474acfce4dfed58794665e478d1547739f2e780f1bb4ca9b133097d401'] = $true
$MozillaKeyIds['c91b538112fe04d516d1aabc9a6fb7a095196eca'] = $true
$MozillaRoots['40f6af0346a99aa1cd1d555a4e9cce62c7f9634603ee406615833dc8c8d00367'] = $true
$MozillaKeyIds['fbef0d869eb0e3dda9b9f121177f3efcf0772b1a'] = $true
$MozillaRoots['4200f5043ac8590ebb527d209ed1503029fbcbd41ca1b506ec27f15ade7dac69'] = $true
$MozillaKeyIds['af4404c2417e4883db4e3902ecec847ae6cec9a4'] = $true
$MozillaRoots['4348a0e9444c78cb265e058d5e8944b4d84f9662bd26db257f8934a443c70161'] = $true
$MozillaKeyIds['03de503556d14cbb66f0a3e21b1bc397b23dd155'] = $true
$MozillaRoots['43df5774b03e7fef5fe40d931a7bedf1bb2e6b42738c4e6d3841103d3aa7f339'] = $true
$MozillaKeyIds['6a72267ad01eef7de73b6951d46c8d9f901266ab'] = $true
$MozillaRoots['44b545aa8a25e65a73ca15dc27fc36d24c1cb9953a066539b11582dc487b4833'] = $true
$MozillaKeyIds['b4220b829924010e9cbbe40efdbffb972093992a'] = $true
$MozillaRoots['45140b3247eb9cc8c5b4f0d7b53091f73292089e6e5a63e2749dd3aca9198eda'] = $true
$MozillaKeyIds['3a9a8507106728b6eff6bd05416e20c194da0fde'] = $true
$MozillaRoots['46edc3689046d53a453fb3104ab80dcaec658b2660ea1629dd7e867990648716'] = $true
$MozillaKeyIds['653fc78a86c63cdd3c545c35f83aed520c4757c8'] = $true
$MozillaRoots['49e7a442acf0ea6287050054b52564b650e4f49e42e348d6aa38e039e957b1c1'] = $true
$MozillaKeyIds['fdda14c49f30de21bd1e4239fcab632349e0f184'] = $true
$MozillaRoots['4b009c1034494f9ab56bba3ba1d62731fc4d20d8955adcec10a925607261e338'] = $true
$MozillaKeyIds['0693a30a5e286937aa611debebfc2d6f23e4f3a0'] = $true
$MozillaRoots['4fa3126d8d3a11d1c4855a4f807cbad6cf919d3a5a88b03bea2c6372d93c40c9'] = $true
$MozillaKeyIds['035cab738187a8ccb0a6d594e2369649ff05992c'] = $true
$MozillaRoots['4ff460d54b9c86dabfbcfc5712e0400d2bed3fbc4d4fbdaa86e06adcd2a9ad7a'] = $true
$MozillaKeyIds['3ae10986d4cf19c29676744976dce035c663639a'] = $true
$MozillaRoots['513b2cecb810d4cde5dd85391adfc6c2dd60d87bb736d2b521484aa47a0ebef6'] = $true
$MozillaKeyIds['0a85a9776505987c4081f80f972c38f10aec3ccf'] = $true
$MozillaRoots['52f0e1c4e58ec629291b60317f074671b85d7ea80d5b07273463534b32b40234'] = $true
$MozillaKeyIds['bbaf7e023dfaa6f13c848eadee3898ecd93232d4'] = $true
$MozillaRoots['552f7bdcf1a7af9e6ce672017f4f12abf77240c78e761ac203d1d9d20ac89988'] = $true
$MozillaKeyIds['ecd7e382d2715d644cdf2e673fe7ba98ae1c0f4f'] = $true
$MozillaRoots['554153b13d2cf9ddb753bfbe1a4e0ae08d0aa4187058fe60a2b862b2e4b87bcb'] = $true
$MozillaKeyIds['01b92fefbf118660f24fd0416eab731fe7d26e49'] = $true
$MozillaRoots['55903859c8c0c3ebb8759ece4e2557225ff5758bbd38ebd48276601e1bd58097'] = $true
$MozillaKeyIds['55a98489d2c132bd18cb6ca6074ec8e79dbe8290'] = $true
$MozillaRoots['55926084ec963a64b96e2abe01ce0ba86a64fbfebcc7aab5afc155b37fd76066'] = $true
$MozillaKeyIds['52d8883ac89f7866ed89f37b387094c9020236d0'] = $true
$MozillaRoots['568d6905a2c88708a4b3025190edcfedb1974a606a13c6e5290fcb2ae63edab5'] = $true
$MozillaKeyIds['9c5f00dfaa01d7302b3888a2b86d4a9cf2119183'] = $true
$MozillaRoots['574df6931e278039667b720afdc1600fc27eb66dd3092979fb73856487212882'] = $true
$MozillaKeyIds['d24ab1517f06f0d1821f4e6e5fab83fc48d4b091'] = $true
$MozillaRoots['578af4ded0853f4e5998db4aeaf9cbea8d945f60b620a38d1a3c13b2bc7ba8e1'] = $true
$MozillaKeyIds['e372cc6e959947b1e6b3614cd1cbabe3bacdde9f'] = $true
$MozillaRoots['57de0583efd2b26e0361da99da9df4648def7ee8441c3b728afa9bcde0f9b26a'] = $true
$MozillaKeyIds['65cdebab351e003e7ed574c01cb473470e1a642f'] = $true
$MozillaRoots['59769007f7685d0fcd50872f9f95d5755a5b2b457d81f3692b610a98672f0e1b'] = $true
$MozillaRoots['5a2fc03f0c83b090bbfa40604b0988446c7636183df9846e17101a447fb8efd6'] = $true
$MozillaKeyIds['179dcd1e8bd6392b70d35cd4a0b81fb000fcc561'] = $true
$MozillaRoots['5c58468d55f58e497e743982d2b50010b6d165374acf83a7d4a32db768c4408e'] = $true
$MozillaKeyIds['0876cdcb07ff24f6c5cdedbb90bce284374675f7'] = $true
$MozillaRoots['5cc3d78e4e1d5e45547a04e6873e64f90cf9536d1ccc2ef800f355c4c5fd70fd'] = $true
$MozillaKeyIds['e3fe2dfd28d00bb5bab6a2c4bf06aa058c93fb2f'] = $true
$MozillaRoots['5d56499be4d2e08bcfcad08a3e38723d50503bde706948e42f55603019e528ae'] = $true
$MozillaKeyIds['ed4419c0d3f0068beea47bbe42e72654c88e3676'] = $true
$MozillaRoots['62dd0be9b9f50a163ea0f8e75c053b1eca57ea55c8688f647c6881f2c8357b95'] = $true
$MozillaKeyIds['5b257b96a465517eb839f3c078665ee83ae7f0ee'] = $true
$MozillaRoots['657cfe2fa73faa38462571f332a2363a46fce7020951710702cdfbb6eeda3305'] = $true
$MozillaKeyIds['82212d66c6d7a0e015ebce4c0977c4609e546e03'] = $true
$MozillaRoots['69729b8e15a86efc177a57afb7171dfc64add28c2fca8cf1507e34453ccb1470'] = $true
$MozillaKeyIds['7c4296aede4b483bfa92f89e8ccf6d8ba9723795'] = $true
$MozillaRoots['6b328085625318aa50d173c98d8bda09d57e27413d114cf787a0f5d06c030cf6'] = $true
$MozillaKeyIds['8d06667424763af389f7bcd6bd477d2fbc105f4b'] = $true
$MozillaRoots['6b9c08e86eb0f767cfad65cd98b62149e5494a67f5845e7bd1ed019f27b86bd6'] = $true
$MozillaKeyIds['350fc836635ee2a3ecf93b6615ce5152e3919a3d'] = $true
$MozillaRoots['6c61dac3a2def031506be036d2a6fe401994fbd13df9c8d466599274c446ec98'] = $true
$MozillaKeyIds['ccfa6793f0b6b8d0a5c01ef353fd8c53df83d796'] = $true
$MozillaRoots['70a73f7f376b60074248904534b11482d5bf0e698ecc498df52577ebf2e93b9a'] = $true
$MozillaKeyIds['9dc067a60c22d926f545aba665521127d845ac63'] = $true
$MozillaRoots['73c176434f1bc6d5adf45b0e76e727287c8de57616c1e6e6141a2b2cbc7d8e4c'] = $true
$MozillaKeyIds['6890e467a4a65380c78666a4f1f74b43fb84bd6d'] = $true
$MozillaRoots['7431e5f4c3c1ce4690774f0b61e05440883ba9a01ed00ba6abd7806ed3b118cf'] = $true
$MozillaKeyIds['b13ec36903f8bf4701d498261a0802ef63642bc3'] = $true
$MozillaRoots['77b82cd8644c4305f7acc5cb156b45675004033d51c60c6202a8e0c33467d3a0'] = $true
$MozillaKeyIds['e0aa3f258d9f445cc13ae82eae774c843e670cf4'] = $true
$MozillaRoots['7bb647a62aeeac88bf257aa522d01ffea395e0ab45c73f93f65654ec38f25a06'] = $true
$MozillaKeyIds['5673586495f9921ab0122a046279a14015882149'] = $true
$MozillaRoots['7d05ebb682339f8c9451ee094eebfefa7953a114edb2f44949452fab7d2fc185'] = $true
$MozillaKeyIds['cec34ab99955f2b8db60bfa97ebd56b59736a7d6'] = $true
$MozillaRoots['7e37cb8b4c47090cab36551ba6f45db840680fba166a952db100717f43053fc2'] = $true
$MozillaKeyIds['cbd0bda9e1980551a14d37a28379ce8d1d2ae484'] = $true
$MozillaRoots['81a9088ea59fb364c548a6f85559099b6f0405efbf18e5324ec9f457ba00112f'] = $true
$MozillaKeyIds['744999d1ffb47a684575c37eb4dcccce3933da08'] = $true
$MozillaRoots['8560f91c3624daba9570b5fea0dbe36ff11a8323be9486854fb3f34a5571198d'] = $true
$MozillaKeyIds['488714ace3c39e90603ad7ca89eed3ad8cb45066'] = $true
$MozillaRoots['85666a562ee0be5ce925c1d8890a6f76a87ec16d4d7d5f29ea7419cf20123b69'] = $true
$MozillaKeyIds['dd040907a2f57a7d5253129295ee3880250da659'] = $true
$MozillaRoots['85a0dd7dd720adb7ff05f83d542b209dc7ff4528f7d677b18389fea5e5c49e86'] = $true
$MozillaKeyIds['1a8462bc484c332504d4eed0f603c41946d1946b'] = $true
$MozillaRoots['86a1ecba089c4a8d3bbe2734c612ba341d813e043cf9e8a862cd5c57a36bbe6b'] = $true
$MozillaKeyIds['7c5d028413d4cc8a9b81ce171c2e291e9c486342'] = $true
$MozillaRoots['88ef81de202eb018452e43f864725cea5fbd1fc2d9d205730709c5d8b8690f46'] = $true
$MozillaKeyIds['c617d0bca8ea0243f21b06995d2b9020b9d79ce4'] = $true
$MozillaRoots['88f438dcf8ffd1fa8f429115ffe5f82ae1e06e0c70c375faad717b34a49e7265'] = $true
$MozillaKeyIds['d29f88dfa1cd2cbdecf53b0101933327b2eb604b'] = $true
$MozillaRoots['8a71de6559336f426c26e53880d00d88a18da4c6a91f0dcb6194e206c5c96387'] = $true
$MozillaKeyIds['54627063f1758443588ed11620b1c6ac1abcf689'] = $true
$MozillaRoots['8a866fd1b276b57e578e921c65828a2bed58e9f2f288054134b7f1f4bfc9cc74'] = $true
$MozillaKeyIds['a397d6f35ea210e1ab459f3c17643cee01709ccc'] = $true
$MozillaRoots['8d25cd97229dbf70356bda4eb3cc734031e24cf00fafcfd32dc76eb5841c7ea8'] = $true
$MozillaKeyIds['bbffca8e239f4f99cadbe268a6a51527171ed90e'] = $true
$MozillaRoots['8e8221b2e7d4007836a1672f0dcc299c33bc07d316f132fa1a206d587150f1ce'] = $true
$MozillaKeyIds['aafc91101b87915f16b9bf4f4b915e001cb13280'] = $true
$MozillaRoots['8ecde6884f3d87b1125ba31ac3fcb13d7016de7f57cc904fe1cb97c6ae98196e'] = $true
$MozillaKeyIds['8418cc8534ecbc0c94942e08599cc7b2104e0a08'] = $true
$MozillaRoots['8faf7d2e2cb4709bb8e0b33666bf75a5dd45b5de480f8ea8d4bfe6bebc17f2ed'] = $true
$MozillaKeyIds['fb2e37eee3847a272ecd1935b1337cffd44442b9'] = $true
$MozillaRoots['8fe4fb0af93a4d0d67db0bebb23e37c71bf325dcbcdd240ea04daf58b47e1840'] = $true
$MozillaKeyIds['ede76f765abf60ec495bc6a577bb7216719bc43d'] = $true
$MozillaRoots['91e2f5788d5810eba7ba58737de1548a8ecacd014598bc0b143e041b17052552'] = $true
$MozillaKeyIds['bf5920360079a0a0226b8cd5f261d2b82ccb824a'] = $true
$MozillaRoots['945bbc825ea554f489d1fd51a73ddf2ea624ac7019a05205225c22a78ccfa8b4'] = $true
$MozillaKeyIds['a34106ac906dd14aeb75a54a1099b3b1a18b4af7'] = $true
$MozillaRoots['96bcec06264976f37460779acf28c5a7cfe8a3c0aae11a8ffcee05c0bddf08c6'] = $true
$MozillaKeyIds['79b459e67bb6e5e40173800888c81a58f6e99b6e'] = $true
$MozillaRoots['97552015f5ddfc3c8788c006944555408894450084f100867086bc1a2bb58dc8'] = $true
$MozillaKeyIds['99e019670d62db76b3da3db85be8fd42d2310e87'] = $true
$MozillaRoots['9a114025197c5bb95d94e63d55cd43790847b646b23cdf11ada4a00eff15fb48'] = $true
$MozillaKeyIds['c98077e0629282f5469cf3baf74cc3deb8a3ad39'] = $true
$MozillaRoots['9a296a5182d1d451a2e37f439b74daafa267523329f90f9a0d2007c334e23c9a'] = $true
$MozillaKeyIds['dc2e1fd1613779e4abd5d5b31271683d6a689c22'] = $true
$MozillaRoots['9a6ec012e1a7da9dbe34194d478ad7c0db1822fb071df12981496ed104384113'] = $true
$MozillaKeyIds['d287b4e3df37279355f656ea81e536cc8c1e3fbd'] = $true
$MozillaRoots['9bea11c976fe014764c1be56a6f914b5a560317abd9988393382e5161aa0493c'] = $true
$MozillaKeyIds['81c48cccf5e430ffa50c085f8c1567217401dfdf'] = $true
$MozillaRoots['a040929a02ce53b4acf4f2ffc6981ce4496f755e6d45fe0b2a692bcd52523f36'] = $true
$MozillaKeyIds['711567c8c8c9bd755d72d038186a9df37124540b'] = $true
$MozillaRoots['a1339d33281a0b56e557d3d32b1ce7f9367eb094bd5fa72a7e5004c8ded7cafe'] = $true
$MozillaKeyIds['2e16a94a18b5cbccf56f50f3235ff85de7acf0c8'] = $true
$MozillaRoots['b085d70b964f191a73e4af0d54ae7a0e07aafdaf9b71dd0862138ab7325a24a2'] = $true
$MozillaKeyIds['54b07bad45b8e2407ffb0a6efbbe33c93ca384d5'] = $true
$MozillaRoots['b2fae53e14ccd7ab9212064701ae279c1d8988facb775fa8a008914e663988a8'] = $true
$MozillaKeyIds['762825d67de0669a7a09b26a3b8e33d736d34fa2'] = $true
$MozillaRoots['b4585f22e4ac756a4e8612a1361c5d9d031a93fd84febb778fa3068b0fc42dc2'] = $true
$MozillaKeyIds['f32818cb6475ee292aebedae23583885ebc82207'] = $true
$MozillaRoots['b676f2eddae8775cd36cb0f63cd1d4603961f49e6265ba013a2f0307b6d0b804'] = $true
$MozillaKeyIds['b6a1543902c3a03f8e8abcfad4f81ca6d13a0efd'] = $true
$MozillaRoots['bc4d809b15189d78db3e1d8cf4f9726a795da1643ca5f1358e1ddb0edc0d7eb3'] = $true
$MozillaKeyIds['fb5a48d0802040f2a8e90007691977a7e6c3f4cf'] = $true
$MozillaRoots['bd71fdf6da97e4cf62d1647add2581b07d79adf8397eb4ecba9c5e8488821423'] = $true
$MozillaKeyIds['9aaf297ac011353526513000c36afe40d5aed63c'] = $true
$MozillaRoots['be4b56cb5056c0136a526df444508daa36a0b54f42e4ac38f72af470e479654c'] = $true
$MozillaKeyIds['a5bb4a97ceb32b7fa431de97835983a66f71cbde'] = $true
$MozillaRoots['beb00b30839b9bc32c32e4447905950641f26421b15ed089198b518ae2ea1b99'] = $true
$MozillaKeyIds['87111508d1aac1780cb1afcec6c990efbf3004c0'] = $true
$MozillaRoots['bef256daf26e9c69bdec1602359798f3caf71821a03e018257c53c65617f3d4a'] = $true
$MozillaKeyIds['93e143635c3c9dd627f352ec17b2a9af2cf776f8'] = $true
$MozillaRoots['bfd88fe1101c41ae3e801bf8be56350ee9bad1a6b9bd515edc5c6d5b8711ac44'] = $true
$MozillaKeyIds['6a385b268dde8b5af24f7a54831918e30835a6ba'] = $true
$MozillaRoots['bfff8fd04433487d6a8aa60c1a29767a9fc2bbb05e420f713a13b992891d3893'] = $true
$MozillaKeyIds['e2c9409f4dcee89aa17ccf0e3f65c529886a1951'] = $true
$MozillaRoots['c0076b9ef0531fb1a656d67c4ebe97cd5dbaa41ef44598acc2489878c92d8711'] = $true
$MozillaKeyIds['2c8553bbb143cd32ea9ea387fea298a8a693e910'] = $true
$MozillaRoots['c0a6f4dc63a24bfdcf54ef2a6a082a0a72de35803e2ff5ff527ae5d87206dfd5'] = $true
$MozillaKeyIds['1e0cf7b667f2e192260945c055392e773f424aa2'] = $true
$MozillaRoots['c32ffd9f46f936d16c3673990959434b9ad60aafbb9e7cf33654f144cc1ba143'] = $true
$MozillaKeyIds['898f2fa3e82ba014547bf356b8265f67380b9cd0'] = $true
$MozillaRoots['c741f70f4b2a8d88bf2e71c14122ef53ef10eba0cfa5e64cfa20f418853073e0'] = $true
$MozillaKeyIds['09cb597f86b2708f1ac339e3c0d9e9bfbb4db223'] = $true
$MozillaRoots['c90f26f0fb1b4018b22227519b5ca2b53e2ca5b3be5cf18efe1bef47380c5383'] = $true
$MozillaKeyIds['d122da4c59f14b5f2638aa9dd6eeeb0dc3fba961'] = $true
$MozillaRoots['cb3ccbb76031e5e0138f8dd39a23f9de47ffc35e43c1144cea27d46a5ab1cb5f'] = $true
$MozillaKeyIds['4e2254201895e6e36ee60ffafab912ed06178f39'] = $true
$MozillaRoots['cbb522d7b7f127ad6a0113865bdf1cd4102e7d0759af635a7cf4720dc963c53b'] = $true
$MozillaKeyIds['8ff04b7fa82e4524ae4d50fa639a8bdee2dd1bbc'] = $true
$MozillaRoots['cbb9c44d84b8043e1050ea31a69f514955d7bfd2e2c6b49301019ad61d9f5058'] = $true
$MozillaKeyIds['310a908fb6c69dd2444b80b5a2e61fb1124f1b95'] = $true
$MozillaRoots['d43af9b35473755c9684fc06d7d8cb70ee5c28e773fb294eb41ee71722924d24'] = $true
$MozillaKeyIds['d9743ae4303d0df712dc7e5a059f1e349af7e114'] = $true
$MozillaRoots['d48d3d23eedb50a459e55197601c27774b9d7b18c94d5a059511a10250b93168'] = $true
$MozillaKeyIds['188756e06e77ee24353c4e739a1fd6e1e2797e2b'] = $true
$MozillaRoots['d947432abde7b7fa90fc2e6b59101b1280e0e1c7e4e40fa3c6887fff57a7f4cf'] = $true
$MozillaKeyIds['e4af2b26711a2b4827852f52662ceff08913713e'] = $true
$MozillaRoots['d95d0e8eda79525bf9beb11b14d2100d3294985f0c62d9fabd9cd999eccb7b1d'] = $true
$MozillaKeyIds['0a4823a660a4920a33ea935bc557ea254dbd12ee'] = $true
$MozillaRoots['dd6936fe21f8f077c123a1a521c12224f72255b73e03a7260693e8a24b0fa389'] = $true
$MozillaKeyIds['f08f593800b3f58f9a960cd5ebfa7baa17e81312'] = $true
$MozillaRoots['e0d3226aeb1163c2e48ff9be3b50b4c6431be7bb1eacc5c36b5d5ec509039a08'] = $true
$MozillaKeyIds['40e4e4f223ef38cab0ae577ff221301634dbbc92'] = $true
$MozillaRoots['e23d4a036d7b70e9f595b1422079d2b91edfbb1fb651a0633eaa8a9dc5f80703'] = $true
$MozillaKeyIds['b599f8afb094f5e320d60aadce4e56a42e6e42ed'] = $true
$MozillaRoots['e35d28419ed02025cfa69038cd623962458da5c695fbdea3c22b0bfb25897092'] = $true
$MozillaKeyIds['d3ecc73a656ecce1da769a56fb9cf3866d57e581'] = $true
$MozillaRoots['e3b6a2db2ed7ce48842f7ac53241c7b71d54144bfb40c11f3f1d0b42f5eea12d'] = $true
$MozillaKeyIds['1aedfe413990b42459be01f252d545f65a39dc11'] = $true
$MozillaRoots['e59aaa816009c22bff5b25bad37df306f049797c1f81d85ab089e657bd8f0044'] = $true
$MozillaKeyIds['739110abff55b35a7c0925d5b2ba08a06bab1f6d'] = $true
$MozillaRoots['e74fbda55bd564c473a36b441aa799c8a68e077440e8288b9fa1e50e4bbaca11'] = $true
$MozillaKeyIds['861ce7fe2da54a8b08fe2811fabea366f860592f'] = $true
$MozillaRoots['e778f0f095fe843729cd1a0082179e5314a9c291442805e1fb1d8fb6b8886c3a'] = $true
$MozillaKeyIds['eb41c8aefcd59e5148f5bd8bf4872093412bd3f4'] = $true
$MozillaRoots['e793c9b02fd8aa13e21c31228accb08119643b749c898964b1746d46c3d4cbd2'] = $true
$MozillaKeyIds['5379bf5aaa2b4acf5480e1d89bc09df2b20366cb'] = $true
$MozillaRoots['eaa962c4fa4a6bafebe415196d351ccd888d4f53f3fa8ae6d7c466a94e6042bb'] = $true
$MozillaKeyIds['e08c9bdb2549b3f17c86d6b242870bd06ba0d9e4'] = $true
$MozillaRoots['ebc5570c29018c4d67b1aa127baf12f703b4611ebc17b7dab5573894179b93fa'] = $true
$MozillaKeyIds['f77dc5fdc4e89a1b7764a7f51da0ccbf87609a6d'] = $true
$MozillaRoots['edf7ebbca27a2a384d387b7d4010c666e2edb4843e4c29b4ae1d5b9332e6b24d'] = $true
$MozillaKeyIds['47b8cdffe56feef8b2ec2f4e0ef925b08e3c6bc3'] = $true
$MozillaRoots['eec5496b988ce98625b934092eec2908bed0b0f316c2d4730c84eaf1f3d34881'] = $true
$MozillaKeyIds['d3948a4c62132a192eccaf728a7d36d79a1cdc67'] = $true
$MozillaRoots['efc65cadbb59adb6efe84da22311b35624b71b3b1ea0da8b6655174ec8978646'] = $true
$MozillaKeyIds['b6a797823d74859bf73c9f939a957975528c6d47'] = $true
$MozillaRoots['f015ce3cc239bfef064be9f1d2c417e1a0264a0a94be1f0c8d121864eb6949cc'] = $true
$MozillaKeyIds['f27717fa5ea8fef63d71d568bac9460c38d8afb0'] = $true
$MozillaRoots['f1c1b50ae5a20dd8030ec9f6bc24823dd367b5255759b4e71b61fce9f7375d73'] = $true
$MozillaKeyIds['4232b616fa04fdfe5d4b7ac3fdf74c401d5a43af'] = $true
$MozillaRoots['f356bea244b7a91eb35d53ca9ad7864ace018e2d35d5f8f96ddf68a6f41aa474'] = $true
$MozillaKeyIds['a7a506b12ca60960eed197e970aebc3b196cdb21'] = $true
$MozillaRoots['f3896f88fe7c0a882766a7fa6ad2749fb57a7f3e98fb769c1fa7b09c2c44d5ae'] = $true
$MozillaKeyIds['c5efedccd88d21c648e4e3d7142ea71693e59801'] = $true
$MozillaRoots['fb8fec759169b9106b1e511644c618c51304373f6c0643088d8beffd1b997599'] = $true
$MozillaKeyIds['9c5fd06c63a35f93ca939808ad8c87a52c5cc137'] = $true
$MozillaRoots['fd73dad31c644ff1b43bef0ccdda96710b9cd9875eca7e31707af3e96d522bbd'] = $true
$MozillaKeyIds['b503f7763b61826a12aa1853eb032194bffececa'] = $true
$MozillaRoots['fe7696573855773e37a95e7ad4d9cc96c30157c15d31765ba9b15704e1ae78fd'] = $true
$MozillaKeyIds['8cfb1c75bc02d39f4e2e48d9f96054aac4b34ffa'] = $true
$MozillaRoots['ffe943d793424b4f7c440c1c3d648d5363f34b82dc87aa7a9f118fc5dee101f1'] = $true
$MozillaKeyIds['47d0e7b122ff9d2cf5d95760b3b1b17095ef617a'] = $true

$script:Facts = [hashtable]::Synchronized(@{})
$script:HasRed = $false
$script:HasYellow = $false
$script:Output = [Console]::OpenStandardOutput()
function Write-Line([string]$Line) {
    $bytes = [Text.Encoding]::UTF8.GetBytes($Line + "`n")
    $script:Output.Write($bytes, 0, $bytes.Length)
    $script:Output.Flush()
}
function Ascii([object]$Value) { return ([string]$Value -replace '[^\x20-\x7e]', '') }
function Fact([string]$Key) { return (Ascii $script:Facts[$Key]) }
function Emit([string]$Id, [string]$Color, [string]$Item, [hashtable]$Values = @{}) {
    $suffix = ''
    if ($Color -eq 'red' -and (Fact 'ci_runner') -eq '1' -and ($Rules['ciRunner.softens'].Split(' ') -ccontains $Item)) {
        $Color = 'yellow'; $suffix = $Messages['check.ci_suffix']
    }
    $line = $Messages[$Id]
    foreach ($key in $Values.Keys) { $line = $line.Replace('{' + $key + '}', (Ascii $Values[$key])) }
    switch ($Color) {
        'red' { $script:HasRed = $true; $mark = $Messages['mark.red'] }
        'yellow' { $script:HasYellow = $true; $mark = $Messages['mark.yellow'] }
        'green' { $mark = $Messages['mark.green'] }
    }
    Write-Line ($mark + ' ' + $line + $suffix)
}
function Version-Valid([string]$Value) { return $Value -match '^[0-9]+(\.[0-9]+)*$' }
function Version-Ge([string]$Actual, [string]$Minimum) {
    $a = $Actual.Split('.'); $b = $Minimum.Split('.')
    for ($i = 0; $i -lt [Math]::Max($a.Length, $b.Length); $i++) {
        $left = 0.0; $right = 0.0
        if ($i -lt $a.Length) { $left = [double]::Parse($a[$i], [Globalization.CultureInfo]::InvariantCulture) }
        if ($i -lt $b.Length) { $right = [double]::Parse($b[$i], [Globalization.CultureInfo]::InvariantCulture) }
        if ($left -gt $right) { return $true }; if ($left -lt $right) { return $false }
    }
    return $true
}
function Number([string]$Value) { return $Value -match '^[0-9]{1,16}$' }
function Verdict {
    Write-Line ''
    if ($script:HasRed) {
        Write-Line $Messages['verdict.fail']
        Write-Line '@@board step=check status=fail code=CHECK_RED'
        return 20
    }
    if ($script:HasYellow) {
        Write-Line $Messages['verdict.notes']
        Write-Line '@@board step=check status=ok code=CHECK_NOTES'
    } else {
        Write-Line $Messages['verdict.ok']
        Write-Line '@@board step=check status=ok code=CHECK_OK'
    }
    return 0
}
function Evaluate {
    Write-Line $Messages['check.title']
    Write-Line $Messages['check.nothing_installed']
    if ((Fact 'platform') -cne 'windows') {
        Emit 'check.wrong_platform_windows' 'red' 'platform'
        return (Verdict)
    }
    Emit 'check.platform_windows' 'green' 'platform'
    $build = Fact 'win_build'
    if ((Fact 'win_edition') -ceq 'server') { Emit 'win.version.server' 'red' 'windows-version' }
    elseif (!(Number $build)) { Emit 'win.version.unknown' 'yellow' 'windows-version' }
    elseif ([double]$build -lt [double]$Rules['windows.minBuild']) { Emit 'win.version.old' 'red' 'windows-version' }
    else { Emit 'win.version.ok' 'green' 'windows-version' }
    $arch = Fact 'arch'
    if (!$arch) { Emit 'win.arch.unknown' 'yellow' 'arch' }
    elseif ($Rules['windows.architectures'].Split(' ') -ccontains $arch) { Emit 'win.arch.ok' 'green' 'arch' }
    else { Emit 'win.arch.arm' 'red' 'arch' }
    $memory = Fact 'memory_bytes'
    if (Number $memory) {
        $gb = [double]$memory / 1073741824
        $values = @{ gb = [Math]::Floor($gb + 0.5); min = $Rules['memory.minGB']; recommended = $Rules['memory.recommendedGB'] }
        $tolerance = [double]::Parse($Rules['memory.toleranceGB'], [Globalization.CultureInfo]::InvariantCulture)
        if ($gb -lt ([double]$Rules['memory.minGB'] - $tolerance)) { Emit 'memory.fail' 'red' 'memory' $values }
        elseif ($gb -lt ([double]$Rules['memory.recommendedGB'] - $tolerance)) { Emit 'memory.warn' 'yellow' 'memory' $values }
        else { Emit 'memory.ok' 'green' 'memory' $values }
    } else { Emit 'memory.unknown' 'yellow' 'memory' }
    $disk = Fact 'disk_free_bytes'
    if (Number $disk) {
        $gb = [Math]::Floor([double]$disk / 1000000000)
        $values = @{ gb = $gb; min = $Rules['windows.minFreeDiskGB'] }
        if ($gb -lt [double]$Rules['windows.minFreeDiskGB']) { Emit 'disk.fail' 'red' 'disk' $values }
        else { Emit 'disk.ok' 'green' 'disk' $values }
    } else { Emit 'disk.unknown' 'yellow' 'disk' }
    switch -CaseSensitive (Fact 'admin') {
        '1' { Emit 'win.admin.ok' 'green' 'admin' }
        '0' { Emit 'win.admin.warn' 'yellow' 'admin' }
        default { Emit 'win.admin.unknown' 'yellow' 'admin' }
    }
    switch -CaseSensitive (Fact 'virt') {
        'on' { Emit 'win.virt.ok' 'green' 'virtualization' }
        'off' { Emit 'win.virt.off' 'red' 'virtualization' }
        default { Emit 'win.virt.unknown' 'yellow' 'virtualization' }
    }
    switch -CaseSensitive (Fact 'managed') {
        '1' { Emit 'win.managed.warn' 'yellow' 'managed' }
        '0' { Emit 'win.managed.ok' 'green' 'managed' }
        default { Emit 'win.managed.unknown' 'yellow' 'managed' }
    }
    switch -CaseSensitive (Fact 'sandbox_user') {
        'same' { Emit 'win.sandbox_user.ok' 'green' 'sandbox-user' }
        'different' { Emit 'win.sandbox_user.fail' 'red' 'sandbox-user' }
        default { Emit 'win.sandbox_user.unknown' 'yellow' 'sandbox-user' }
    }
    switch -CaseSensitive (Fact 'wsl_launch') {
        'ok' { Emit 'win.wsl.ok' 'green' 'wsl' }
        'blocked' { Emit 'win.wsl.blocked' 'red' 'wsl' }
        'policy' { Emit 'win.wsl.policy' 'red' 'wsl' }
        default { Emit 'win.wsl.unknown' 'yellow' 'wsl' }
    }
    $version = Fact 'claude_version'
    $values = @{ version = $version; min = $Rules['claude.minVersion'] }
    if ((Fact 'claude_found') -cne '1') { Emit 'claude.missing' 'yellow' 'claude' }
    elseif (!(Version-Valid $version)) { Emit 'claude.unknown' 'yellow' 'claude' }
    elseif (Version-Ge $version $Rules['claude.minVersion']) { Emit 'claude.ok' 'green' 'claude' $values }
    else { Emit 'claude.old' 'red' 'claude' $values }
    $tier = Fact 'subscription_type'
    if ($tier -cnotmatch '^[a-z0-9_-]{1,24}$') { $tier = '' }
    if ((Fact 'logged_in') -ceq '0') { Emit 'tier.not_logged_in' 'yellow' 'tier' }
    elseif ($tier -ceq $Rules['claude.requiredSubscriptionType']) { Emit 'tier.max' 'green' 'tier' }
    elseif ($tier) { Emit 'tier.other' 'red' 'tier' @{ tier = $tier } }
    else { Emit 'tier.unknown' 'yellow' 'tier' }
    $blocked = Fact 'net_blocked'; $filtered = Fact 'net_filtered'; $untrusted = Fact 'net_untrusted'
    $blockedHosts = @($blocked -split '\s+' | Where-Object { $_ })
    $offline = $Endpoints.Count -gt 0
    foreach ($site in $Endpoints) { if ($blockedHosts -cnotcontains $site) { $offline = $false } }
    if ($offline) { Emit 'net.offline' 'red' 'network' }
    else { foreach ($site in $blockedHosts) { Emit 'net.blocked' 'red' 'network' @{ host = $site } } }
    if (!$offline) {
        if ($untrusted -ceq '1') { Emit 'net.untrusted' 'red' 'network' }
        if ($filtered -ceq '1') { Emit 'net.filtered' 'yellow' 'network' }
    }
    if (!$blocked -and $filtered -cne '1' -and $untrusted -cne '1') {
        if ($script:Facts.ContainsKey('net_blocked')) { Emit 'net.ok' 'green' 'network' }
        else { Emit 'net.unknown' 'yellow' 'network' }
    }
    return (Verdict)
}

# Every native executable is launched here, with an absolute path. The system
# executables come from System32; the application uses its discovered full path.
function Stop-NativeTree($Process, [bool]$Cleanup, [int]$Timeout = 2000) {
    if ($env:OS -eq 'Windows_NT' -and !$Cleanup -and $Timeout -gt 0) {
        try { [void](Invoke-Native (Join-Path $env:SystemRoot 'System32\taskkill.exe') ('/T /F /PID ' + $Process.Id) $Timeout -Cleanup) } catch {}
    }
    try { if (!$Process.HasExited) { $Process.Kill() } } catch {}
}
function Initialize-NativeJob {
    if ('BoardNativeJob' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public sealed class BoardNativeJob : IDisposable {
    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters { public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes; }
    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits {
        public BasicLimits Basic;
        public IoCounters Io;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
    private IntPtr handle;
    public BoardNativeJob() {
        handle = CreateJobObject(IntPtr.Zero, null);
        if (handle == IntPtr.Zero) throw new Win32Exception();
        var limits = new ExtendedLimits();
        limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if (!SetInformationJobObject(handle, 9, ref limits, (uint)Marshal.SizeOf(limits))) {
            int error = Marshal.GetLastWin32Error(); Dispose(); throw new Win32Exception(error);
        }
    }
    public void Assign(IntPtr process) {
        if (!AssignProcessToJobObject(handle, process)) throw new Win32Exception();
    }
    public void ClearKillOnClose() {
        var limits = new ExtendedLimits();
        if (!SetInformationJobObject(handle, 9, ref limits, (uint)Marshal.SizeOf(limits))) throw new Win32Exception();
    }
    public void Dispose() {
        if (handle != IntPtr.Zero) { CloseHandle(handle); handle = IntPtr.Zero; }
    }
}
'@ -ErrorAction Stop
}

function Native-Error($Exception) {
    while ($null -ne $Exception.InnerException) { $Exception = $Exception.InnerException }
    return ($Exception.GetType().FullName + ' HResult=' + [string]$Exception.HResult)
}
function Test-NativeStage([string]$Stage) {
    if ($env:CAMPAIGN_BOARD_CHECK_TEST -ceq '1' -and $env:CAMPAIGN_BOARD_CHECK_NATIVE_FAIL_STAGE -ceq $Stage) {
        throw (New-Object InvalidOperationException 'INJECTED_PRIVATE_MESSAGE')
    }
}
function New-NativeRead($Stream, [int]$Limit = 0) {
    $read = @{ Stream = $Stream; Buffer = (New-Object byte[] 4096); Chars = (New-Object char[] 4097)
        Decoder = (New-Object Text.UTF8Encoding $false).GetDecoder(); Text = (New-Object Text.StringBuilder)
        Pending = $null; Done = $false; Error = ''; Limit = $Limit }
    try { $read.Pending = $Stream.ReadAsync($read.Buffer, 0, $read.Buffer.Length) }
    catch { $read.Done = $true; $read.Error = Native-Error $_.Exception }
    return $read
}
function Update-NativeRead($Read) {
    if ($null -eq $Read -or $Read.Done -or !$Read.Pending.IsCompleted) { return }
    try {
        $count = $Read.Pending.GetAwaiter().GetResult()
        $length = $Read.Decoder.GetChars($Read.Buffer, 0, $count, $Read.Chars, 0, ($count -eq 0))
        if ($Read.Limit -gt 0) { $length = [Math]::Min($length, [Math]::Max(0, $Read.Limit - $Read.Text.Length)) }
        if ($length -gt 0) { [void]$Read.Text.Append($Read.Chars, 0, $length) }
        if ($count -eq 0) { $Read.Done = $true }
        else { $Read.Pending = $Read.Stream.ReadAsync($Read.Buffer, 0, $Read.Buffer.Length) }
    } catch { $Read.Done = $true; $Read.Error = Native-Error $_.Exception }
}
function Wait-NativeRead($Stdout, $Stderr, [int]$Timeout) {
    $drainClock = [Diagnostics.Stopwatch]::StartNew()
    do {
        Update-NativeRead $Stdout; Update-NativeRead $Stderr
        if (($null -eq $Stdout -or $Stdout.Done) -and ($null -eq $Stderr -or $Stderr.Done)) { return }
        $left = $Timeout - [int]$drainClock.ElapsedMilliseconds
        if ($left -le 0) { return }
        [Threading.Thread]::Sleep([Math]::Min(10, $left))
    } while ($true)
}
function Invoke-Native([string]$File, [string]$Arguments, [int]$Timeout, [switch]$Cleanup) {
    $clock = $null
    $process = New-Object Diagnostics.Process
    $job = $null; $cleanExit = $false; $stdout = $null; $stderr = $null
    # These diagnostics are internal to this helper. The check never prints them.
    $result = @{ Started = $false; StartError = 0; Code = $null; Text = ''; Stderr = ''; ReadDone = $false
        Stage = 'start'; TimedOut = $false; Error = ''; JobUsed = $false }
    try {
        if (!(Get-Variable NativeJobUnavailable -Scope Script -ErrorAction SilentlyContinue)) { $script:NativeJobUnavailable = $false }
        if ($env:OS -eq 'Windows_NT' -and !$Cleanup -and !$script:NativeJobUnavailable) {
            # Compile/setup once, outside the per-call process budget.
            try { Initialize-NativeJob; $job = New-Object BoardNativeJob }
            catch { $script:NativeJobUnavailable = $true }
        }
        $info = New-Object Diagnostics.ProcessStartInfo
        $info.FileName = $File; $info.Arguments = $Arguments
        if ([IO.Path]::GetExtension($File) -match '^\.(cmd|bat)$') {
            $info.FileName = Join-Path $env:SystemRoot 'System32\cmd.exe'
            if (@('', '--version', 'auth status --json') -cnotcontains $Arguments) { throw 'Unsupported batch arguments' }
            $info.EnvironmentVariables['CB_TARGET'] = $File
            $info.Arguments = '/d /v:off /s /c ""%CB_TARGET%" ' + $Arguments + '"'
        }
        $info.UseShellExecute = $false; $info.CreateNoWindow = $true
        $info.RedirectStandardInput = $true
        $info.RedirectStandardOutput = $true; $info.RedirectStandardError = $true
        $info.StandardOutputEncoding = New-Object Text.UTF8Encoding $false
        $info.StandardErrorEncoding = New-Object Text.UTF8Encoding $false
        $process.StartInfo = $info
        Test-NativeStage 'start'
        $clock = [Diagnostics.Stopwatch]::StartNew()
        # Framework creates and flushes the stdin writer during Start, including its preamble.
        $savedInputEncoding = $null
        try {
            try {
                $savedInputEncoding = [Console]::InputEncoding
                [Console]::InputEncoding = New-Object Text.UTF8Encoding $false
            } catch {} # A process without a console may not support changing the encoding.
            [void]$process.Start()
        } finally {
            if ($null -ne $savedInputEncoding) {
                try { [Console]::InputEncoding = $savedInputEncoding } catch {}
            }
        }
        $result.Started = $true
        $result.Stage = 'assign'; Test-NativeStage 'assign'
        if ($null -ne $job) { $job.Assign($process.Handle); $result.JobUsed = $true }
        $stdout = New-NativeRead $process.StandardOutput.BaseStream
        $stderr = New-NativeRead $process.StandardError.BaseStream 4096
        $result.Stage = 'stdin'; Test-NativeStage 'stdin'
        # Close the raw stdin pipe immediately so the child observes EOF.
        $process.StandardInput.BaseStream.Close()
        $result.Stage = 'wait'; Test-NativeStage 'wait'
        # Reserve 200 ms for initial draining and 500 ms for shutdown/final drain.
        $waitLimit = [Math]::Max(0, $Timeout - 700)
        # taskkill receives only the shutdown slice and must be allowed to run.
        if ($Cleanup) { $waitLimit = $Timeout }
        do {
            Update-NativeRead $stdout; Update-NativeRead $stderr
            $remaining = [Math]::Max(0, $waitLimit - [int]$clock.ElapsedMilliseconds)
            if ($process.WaitForExit([Math]::Min(10, $remaining))) { $result.Code = $process.ExitCode; break }
            if ($remaining -le 0) { $result.TimedOut = $true; break }
        } while ($true)
        if (!$result.TimedOut) {
            $result.Stage = 'drain'; Test-NativeStage 'drain'
            # Each stream keeps received text even when a descendant holds EOF.
            $remaining = [Math]::Max(0, $Timeout - [int]$clock.ElapsedMilliseconds)
            $drain = [Math]::Min($remaining, [Math]::Min(3000, [Math]::Max(200, $remaining - 500)))
            Wait-NativeRead $stdout $stderr $drain
            if (!$stdout.Done -or !$stderr.Done) { $result.TimedOut = $true }
        }
        if (!$result.TimedOut -and !$stdout.Error -and !$stderr.Error) {
            $result.Stage = 'done'; Test-NativeStage 'done'
            $cleanExit = $result.Code -eq 0
        }
    } catch {
        $result.Error = Native-Error $_.Exception
        if (!$result.Started) {
            $errorObject = $_.Exception
            while ($null -ne $errorObject) {
                if ($errorObject -is [ComponentModel.Win32Exception]) { $result.StartError = $errorObject.NativeErrorCode; break }
                $errorObject = $errorObject.InnerException
            }
        }
    } finally {
        $needsStop = $result.Started -and ($result.TimedOut -or $result.Error -or ($null -ne $stdout -and $stdout.Error) -or ($null -ne $stderr -and $stderr.Error))
        if ($needsStop) {
            $remaining = [Math]::Max(0, $Timeout - [int]$clock.ElapsedMilliseconds)
            try { Stop-NativeTree $process $Cleanup ([Math]::Min(2000, [Math]::Max(0, $remaining - 500))) } catch {}
        }
        if ($null -ne $job) {
            try { if ($cleanExit) { $job.ClearKillOnClose() } } catch {}
            finally { try { $job.Dispose() } catch {} }
        }
        if ($needsStop) {
            # Once the Job is closed, allow EOF processing within the same budget.
            $remaining = [Math]::Max(0, $Timeout - [int]$clock.ElapsedMilliseconds)
            Wait-NativeRead $stdout $stderr ([Math]::Min(500, $remaining))
        }
        if ($null -ne $stdout) { $result.Text = $stdout.Text.ToString() }
        if ($null -ne $stderr) {
            $result.Stderr = $stderr.Text.ToString()
            while ([Text.Encoding]::UTF8.GetByteCount($result.Stderr) -gt 4096) { $result.Stderr = $result.Stderr.Substring(0, $result.Stderr.Length - 1) }
        }
        if ($null -ne $stdout -and $null -ne $stderr) {
            $result.ReadDone = $stdout.Done -and $stderr.Done -and !$stdout.Error -and !$stderr.Error
            if (!$result.Error -and ($stdout.Error -or $stderr.Error)) {
                $result.Stage = 'drain'
                if ($stdout.Error) { $result.Error = $stdout.Error } else { $result.Error = $stderr.Error }
            }
        }
        try { $process.Dispose() } catch {}
    }
    return $result
}

function Probe-Network {
    # TLS callbacks run on .NET threads without a PowerShell runspace. This small
    # in-memory helper records validation facts without scriptblock callbacks.
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Threading.Tasks;
public sealed class BoardTlsProbe : IDisposable {
    public string Host;
    public TcpClient Client;
    public SslStream Stream;
    public Task Connect;
    public Task Handshake;
    public bool Untrusted;
    public bool Validated;
    public bool Clean;
    public bool Blocked = true;
    private bool retried;
    private bool done;
    private long attemptStart;
    private Dictionary<string, bool> roots;
    private Dictionary<string, bool> keyIds;
    public static bool IsMozillaCertificate(X509Certificate2 cert, Dictionary<string, bool> roots, Dictionary<string, bool> keyIds) {
        using (SHA256 hash = SHA256.Create()) {
            string fingerprint = BitConverter.ToString(hash.ComputeHash(cert.RawData)).Replace("-", "").ToLowerInvariant();
            if (roots.ContainsKey(fingerprint)) return true;
        }
        foreach (X509Extension extension in cert.Extensions) {
            if (extension.Oid.Value != "2.5.29.14") continue;
            var ski = new X509SubjectKeyIdentifierExtension(extension, extension.Critical);
            if (keyIds.ContainsKey(ski.SubjectKeyIdentifier.ToLowerInvariant())) return true;
        }
        return false;
    }
    private bool Validate(object sender, X509Certificate cert, X509Chain chain, SslPolicyErrors errors) {
        Untrusted = errors != SslPolicyErrors.None;
        Validated = true;
        if (chain != null) {
            foreach (X509ChainElement element in chain.ChainElements) {
                if (IsMozillaCertificate(element.Certificate, roots, keyIds)) Clean = true;
            }
        }
        // Complete TLS even with certificate errors to distinguish untrusted
        // from unreachable. No application data or certificate data is sent.
        return true;
    }
    public void Dispose() {
        if (Stream != null) Stream.Dispose();
        if (Client != null) Client.Close();
    }
    private void StartAttempt(long now) {
        Dispose();
        Stream = null; Handshake = null; Connect = null;
        Validated = false; Untrusted = false; Clean = false;
        attemptStart = now;
        Client = new TcpClient();
        Connect = Client.ConnectAsync(Host, 443);
    }
    private void Retry(long now) {
        if (retried) { done = true; return; }
        retried = true;
        // Any failed handshake gets a fresh socket and stream with TLS 1.2.
        try { StartAttempt(now); } catch { done = true; }
    }
    private void Tick(long now) {
        if (done) return;
        if (Handshake == null) {
            if (Connect == null || Connect.IsFaulted || Connect.IsCanceled) { done = true; return; }
            if (!Connect.IsCompleted) { if (now - attemptStart >= 8000) done = true; return; }
            try {
                Stream = new SslStream(Client.GetStream(), false, Validate);
                Handshake = Stream.AuthenticateAsClientAsync(Host, null,
                    (SslProtocols)(retried ? 3072 : (3072 | 12288)), false);
            } catch { Retry(now); return; }
        }
        if (Handshake.Status == TaskStatus.RanToCompletion) { Blocked = false; done = true; }
        else if (Handshake.IsCompleted || now - attemptStart >= 10000) Retry(now);
    }
    public static BoardTlsProbe[] Run(string[] hosts, string[] fingerprints, string[] identifiers) {
        var probes = new List<BoardTlsProbe>();
        var roots = new Dictionary<string, bool>(StringComparer.Ordinal);
        foreach (string fingerprint in fingerprints) roots[fingerprint] = true;
        var keyIds = new Dictionary<string, bool>(StringComparer.Ordinal);
        foreach (string identifier in identifiers) keyIds[identifier] = true;
        var clock = Stopwatch.StartNew();
        try {
            foreach (string host in hosts) {
                var probe = new BoardTlsProbe();
                probe.Host = host; probe.roots = roots; probe.keyIds = keyIds; probes.Add(probe);
                try { probe.StartAttempt(clock.ElapsedMilliseconds); } catch { probe.done = true; }
            }
            while (clock.ElapsedMilliseconds < 20000) {
                bool pending = false;
                foreach (var probe in probes) {
                    probe.Tick(clock.ElapsedMilliseconds);
                    if (!probe.done) pending = true;
                }
                if (!pending) break;
                System.Threading.Thread.Sleep(20);
            }
            return probes.ToArray();
        } finally {
            foreach (var probe in probes) { try { probe.Dispose(); } catch {} }
        }
    }
}
'@ -ErrorAction Stop
    $results = [BoardTlsProbe]::Run([string[]]$Endpoints, [string[]]@($MozillaRoots.Keys), [string[]]@($MozillaKeyIds.Keys))
    Complete-Network $results
}
function Complete-Network($Results) {
    $blocked = @(); $untrusted = '0'; $filtered = '0'
    foreach ($result in $results) {
        if ($result.Blocked) { $blocked += $result.Host }
        if ($result.Untrusted) { $untrusted = '1' }
        if (@('github.com', 'registry.npmjs.org') -ccontains $result.Host -and !$result.Blocked -and $result.Validated -and !$result.Untrusted -and !$result.Clean) { $filtered = '1' }
    }
    $Facts['net_blocked'] = $blocked -join ' '
    $Facts['net_untrusted'] = $untrusted
    $Facts['net_filtered'] = $filtered
}

function Probe {
    if ($Facts['platform'] -ne 'windows') { return }
    try {
        $version = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -ErrorAction Stop
        $Facts['win_build'] = [string]$version.CurrentBuild
        if ($version.InstallationType -match 'Server') { $Facts['win_edition'] = 'server' } else { $Facts['win_edition'] = 'client' }
    } catch {}
    $processor = $null; $system = $null
    try {
        $processor = @(Get-CimInstance Win32_Processor -OperationTimeoutSec 2 -ErrorAction Stop)[0]
        switch ([int]$processor.Architecture) { 9 { $Facts['arch'] = 'x64' }; 12 { $Facts['arch'] = 'arm64' }; 0 { $Facts['arch'] = 'x86' } }
    } catch {}
    try { $system = Get-CimInstance Win32_ComputerSystem -OperationTimeoutSec 2 -ErrorAction Stop } catch {}
    try {
        $memory = (Get-CimInstance Win32_PhysicalMemory -OperationTimeoutSec 2 -ErrorAction Stop | Measure-Object -Property Capacity -Sum).Sum
        if ($memory -gt 0) { $Facts['memory_bytes'] = [string][long]$memory }
    } catch {}
    try { if (!$Facts.ContainsKey('memory_bytes') -and $null -ne $system.TotalPhysicalMemory) { $Facts['memory_bytes'] = [string]$system.TotalPhysicalMemory } } catch {}
    try { $drive = New-Object IO.DriveInfo $env:SystemDrive; $Facts['disk_free_bytes'] = [string]$drive.AvailableFreeSpace } catch {}
    try {
        $groups = Invoke-Native (Join-Path $env:SystemRoot 'System32\whoami.exe') '/groups /fo csv /nh' 2000
        if ($groups.Code -eq 0) { if ($groups.Text -match 'S-1-5-32-544') { $Facts['admin'] = '1' } else { $Facts['admin'] = '0' } }
    } catch {}
    try {
        if ($null -ne $system -and $system.HypervisorPresent -eq $true) { $Facts['virt'] = 'on' }
        elseif ($null -ne $processor -and $null -ne $processor.VirtualizationFirmwareEnabled) {
            if ($processor.VirtualizationFirmwareEnabled) { $Facts['virt'] = 'on' } else { $Facts['virt'] = 'off' }
        }
    } catch {}
    try { Probe-Managed $system } catch {}
    try {
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        $session = [Diagnostics.Process]::GetCurrentProcess().SessionId
        foreach ($explorer in (Get-CimInstance Win32_Process -Filter "Name='explorer.exe'" -OperationTimeoutSec 2 -ErrorAction Stop)) {
            if ($explorer.SessionId -ne $session) { continue }
            $ownerSid = ''; $userName = ''
            try {
                $owner = Invoke-CimMethod -InputObject $explorer -MethodName GetOwnerSid -OperationTimeoutSec 2 -ErrorAction Stop
                if ($owner.ReturnValue -eq 0) { $ownerSid = [string]$owner.Sid }
            } catch {}
            try { $userName = [string]$system.UserName } catch {}
            $Facts['sandbox_user'] = Resolve-SandboxUser $identity.User.Value $ownerSid $identity.Name $userName
            break
        }
    } catch {}
    try { Probe-Wsl ([Environment]::Is64BitProcess) } catch {}
    $claude = $null
    try { $claude = (Get-Command claude -CommandType Application -ErrorAction Stop | Where-Object { $_.Source -match '\.(exe|cmd|bat)$' } | Sort-Object { [IO.Path]::GetExtension($_.Source) -ine '.exe' } | Select-Object -First 1).Source } catch {}
    try {
        if (!$claude) {
            $candidate = Join-Path $env:USERPROFILE '.local\bin\claude.exe'
            if (Test-Path -LiteralPath $candidate -PathType Leaf) { $claude = $candidate }
        }
        if ($claude) { $Facts['claude_found'] = '1' } else { $Facts['claude_found'] = '0' }
    } catch {}
    if ($claude) {
        try {
            $version = Invoke-Native $claude '--version' 10000
            if ($version.Text -match '[0-9]+\.[0-9]+\.[0-9]+') { $Facts['claude_version'] = $Matches[0] }
        } catch {}
        try {
            $response = Invoke-Native $claude 'auth status --json' 10000
            $auth = $response.Text | ConvertFrom-Json -ErrorAction Stop
            $response = $null
            if ($null -ne $auth.PSObject.Properties['loggedIn']) {
                if ($auth.loggedIn -eq $true) { $Facts['logged_in'] = '1' }
                elseif ($auth.loggedIn -eq $false) { $Facts['logged_in'] = '0' }
            }
            $Facts['subscription_type'] = Get-Tier $auth
        } catch {} finally { $auth = $null; $response = $null }
    }
    try {
        if ([Environment]::GetEnvironmentVariable($Rules['ciRunner.variable']) -ceq '1' -and $env:RUNNER_ENVIRONMENT -ceq $Rules['ciRunner.requiresRunnerEnvironment']) { $Facts['ci_runner'] = '1' }
        else { $Facts['ci_runner'] = '0' }
    } catch {}
    if ($env:CAMPAIGN_BOARD_CHECK_TEST -ceq '1' -and $env:CAMPAIGN_BOARD_CHECK_MEMORY_BYTES) {
        $Facts['memory_bytes'] = $env:CAMPAIGN_BOARD_CHECK_MEMORY_BYTES
    }
}

function Resolve-SandboxUser([string]$Sid, [string]$OwnerSid, [string]$Name, [string]$UserName) {
    if ($OwnerSid -and $Sid) {
        if ($OwnerSid -eq $Sid) { return 'same' }; return 'different'
    }
    if ($UserName -and $Name) {
        if ($UserName -ieq $Name) { return 'same' }; return 'different'
    }
    return ''
}
function Probe-Managed($System) {
    if ($null -ne $System -and $System.PartOfDomain -eq $true) { $Facts['managed'] = '1'; return }
    $managed = $false
    if (Test-Path 'HKLM:\SOFTWARE\Microsoft\Enrollments') {
        foreach ($entry in (Get-ChildItem 'HKLM:\SOFTWARE\Microsoft\Enrollments' -ErrorAction SilentlyContinue)) {
            try { if ($entry.GetValue('ProviderID') -eq 'MS DM Server') { $managed = $true; break } } catch {}
        }
    }
    if ($managed) { $Facts['managed'] = '1' } elseif ($null -ne $System) { $Facts['managed'] = '0' }
}
function Probe-Wsl([bool]$Is64Bit) {
    $file = Join-Path $env:SystemRoot 'System32\wsl.exe'
    if (!$Is64Bit) { $file = Join-Path $env:SystemRoot 'Sysnative\wsl.exe' }
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { return }
    $wsl = Invoke-Native $file '--version' 15000
    if (!$wsl.Started) {
        if ($wsl.StartError -eq 5) { $Facts['wsl_launch'] = 'blocked' }
        elseif ($wsl.StartError -eq 1260 -or $wsl.StartError -eq 4551) { $Facts['wsl_launch'] = 'policy' }
    } elseif ($null -ne $wsl.Code) { $Facts['wsl_launch'] = 'ok' }
}
function Get-Tier($Auth) {
    $tier = ''
    if ($null -ne $Auth.PSObject.Properties['subscriptionType']) { $tier = [string]$Auth.subscriptionType }
    if (!$tier -and $null -ne $Auth.PSObject.Properties['planTier']) {
        $tier = [string]$Auth.planTier
        if ($tier -clike 'max*') { $tier = 'max' }
    }
    return $tier
}
function Start-Probes {
    # Start network and local providers together. Both share a single deadline.
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $workers = @()
    $names = @('Native-Error', 'Test-NativeStage', 'New-NativeRead', 'Update-NativeRead', 'Wait-NativeRead', 'Initialize-NativeJob', 'Stop-NativeTree', 'Invoke-Native', 'Probe-Network', 'Complete-Network', 'Probe', 'Resolve-SandboxUser', 'Probe-Managed', 'Probe-Wsl', 'Get-Tier')
    $body = 'param($Facts, $Rules, $Endpoints, $MozillaRoots, $MozillaKeyIds)' + "`nSet-StrictMode -Version 2`n" + '$ErrorActionPreference = ''Stop''; $ProgressPreference = ''SilentlyContinue''' + "`n"
    foreach ($name in $names) {
        $body += 'function ' + $name + ' {' + (Get-Item "Function:\$name").Definition + "`n}`n"
    }
    $commands = @('Probe')
    if ($env:OS -eq 'Windows_NT' -and $env:CAMPAIGN_BOARD_CHECK_NO_NETWORK -ne '1') { $commands = @('Probe-Network', 'Probe') }
    foreach ($command in $commands) {
        $worker = [PowerShell]::Create()
        [void]$worker.AddScript($body + 'try { ' + $command + ' } catch {}').AddArgument($script:Facts).AddArgument($Rules).AddArgument($Endpoints).AddArgument($MozillaRoots).AddArgument($MozillaKeyIds)
        try { $workers += @{ Worker = $worker; Pending = $worker.BeginInvoke() } } catch { $worker.Dispose() }
    }
    foreach ($entry in $workers) {
        try {
            $remaining = [Math]::Max(0, 54000 - [int]$clock.ElapsedMilliseconds)
            if ($entry.Pending.AsyncWaitHandle.WaitOne($remaining)) {
                try { [void]$entry.Worker.EndInvoke($entry.Pending) } catch {}
                $entry.Worker.Dispose()
            } else {
                # A provider can ignore cancellation. Never wait for it to stop.
                [void]$entry.Worker.BeginStop($null, $null)
            }
        } catch {}
    }
    $snapshot = @{}
    [Threading.Monitor]::Enter($script:Facts.SyncRoot)
    try { foreach ($key in $script:Facts.Keys) { $snapshot[$key] = $script:Facts[$key] } }
    finally { [Threading.Monitor]::Exit($script:Facts.SyncRoot) }
    $script:Facts = $snapshot
}

try {
if ($args.Count -gt 0 -and $args[0] -ceq '--facts') {
    try {
        if ($args.Count -eq 2) {
            foreach ($line in [IO.File]::ReadAllLines($args[1], [Text.Encoding]::UTF8)) {
                $index = $line.IndexOf('=')
                if ($index -gt 0) { $script:Facts[$line.Substring(0, $index)] = Ascii $line.Substring($index + 1) }
            }
        }
    } catch {}
} else {
    if ($env:OS -eq 'Windows_NT') { $script:Facts['platform'] = 'windows' }
    else { $script:Facts['platform'] = 'other' }
    try { Start-Probes } catch {}
}
$code = Evaluate
} finally {
    if ($null -ne $originalOutputEncoding) { try { [Console]::OutputEncoding = $originalOutputEncoding } catch {} }
}
exit $code
