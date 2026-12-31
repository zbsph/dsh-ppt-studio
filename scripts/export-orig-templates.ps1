# 原始模板逐页 PNG 导出（保真对照用）：PowerPoint COM（本机有 Office 时可用）
param([string]$Src = $env:PPT_TEMPLATE_LIBRARY, [string]$Out = (Join-Path $env:USERPROFILE '.dsh\ppt-studio\fidelity\orig'))
if (-not $Src) { Write-Error '请通过 -Src 或环境变量 PPT_TEMPLATE_LIBRARY 指定模板源目录'; exit 1 }
$pp = New-Object -ComObject PowerPoint.Application
$pp.Visible = -1
foreach ($f in Get-ChildItem $Src -Filter '*.pptx') {
  $dir = Join-Path $Out $f.BaseName
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $pres = $pp.Presentations.Open($f.FullName, -1, 0, 0)
  $n = $pres.Slides.Count
  for ($i = 1; $i -le $n; $i++) {
    $pres.Slides.Item($i).Export((Join-Path $dir ('{0:D2}.png' -f $i)), 'PNG', 1920, 1080)
  }
  $pres.Close()
  Write-Output ("{0}: {1} slides" -f $f.Name, $n)
}
$pp.Quit()
Write-Output 'DONE'
