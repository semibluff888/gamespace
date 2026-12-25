<#
.SYNOPSIS
  构建网站并发布到自己的 VPS（Nginx 托管的静态站点）；加 -Api 则发布访问统计与投票服务。

.DESCRIPTION
  1. npm run build 生成 dist/
  2. 把 dist/ 打成一个 tgz 包，用 scp 上传到服务器的 /tmp
  3. 在服务器上解压到 <Root>/releases/<发布时间>/，再原子地把 <Root>/current 软链接切到新版本
  4. 只保留最近 <Keep> 个版本（方便回滚）

  服务器上的 Nginx 配置 root 指向 <Root>/current（见 deploy/nginx/games.8201128.xyz.conf）。
  加上 -Api 时只发布 server/ 里的后端服务，不动网站：跑测试 → 上传到 <ApiRoot>/releases/ → 切换 current → 重启服务 →
  健康检查，不正常就自动退回上一个版本。数据库在服务器的 /var/lib/gamespace-api/，发布和退回都不会碰它。
  后端很少改动，平时更新网站、新增作品都不需要 -Api。第一次安装见 DEPLOY.md 第 7 步。

  需要本机能用 ssh / scp 登录服务器（Windows 10/11 自带 OpenSSH 客户端），建议先配置 SSH 密钥免密登录。

.EXAMPLE
  npm run deploy -- -Server root@203.0.113.10
.EXAMPLE
  .\scripts\deploy.ps1 -Server myvps -SkipBuild     # myvps 是 ~/.ssh/config 里的主机别名
.EXAMPLE
  npm run deploy -- -Server myvps -Api              # 只发布后端服务
.EXAMPLE
  .\scripts\deploy.ps1 -DryRun                      # 只构建和打包，打印将要执行的远程命令，不连接服务器
#>
param(
  [string]$Server = $env:GAMESPACE_SERVER,
  [string]$Root = '/var/www/gamespace',
  [string]$ApiRoot = '/opt/gamespace-api',
  [int]$Keep = 3,
  [switch]$Api,
  [switch]$SkipBuild,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

function Write-Step([string]$Message) {
  Write-Host "==> $Message" -ForegroundColor Cyan
}

function Invoke-Checked([string]$Exe, [string[]]$Arguments) {
  & $Exe @Arguments
  if ($LASTEXITCODE -ne 0) { throw "$Exe 执行失败（退出码 $LASTEXITCODE）" }
}

function Invoke-Remote([string]$Exe, [string[]]$Arguments) {
  if ($DryRun) {
    Write-Host "    [dry-run] $Exe $($Arguments -join ' ')" -ForegroundColor DarkGray
    return
  }
  Invoke-Checked $Exe $Arguments
}

if (-not $Server -and -not $DryRun) {
  throw '请用 -Server 指定服务器，例如：npm run deploy -- -Server root@203.0.113.10（也可以设置环境变量 GAMESPACE_SERVER）'
}
if (-not $Server) { $Server = 'user@your-vps' }

$projectRoot = Split-Path -Parent $PSScriptRoot
Set-Location $projectRoot

# 发布后端服务（-Api）
if ($Api) {
  Write-Step '后端测试'
  Invoke-Checked 'npm' @('test')

  $release = Get-Date -Format 'yyyyMMdd-HHmmss'
  $archive = Join-Path ([IO.Path]::GetTempPath()) "gamespace-api-$release.tgz"
  $remoteArchive = "/tmp/gamespace-api-$release.tgz"
  Write-Step '打包 server/ 和 deploy/'
  Invoke-Checked 'tar' @('-czf', $archive, '-C', $projectRoot, 'server', 'deploy/gamespace-stats', 'deploy/systemd')

  $remoteScript = @'
set -euo pipefail
ROOT='__ROOT__'; REL='__REL__'; ARCHIVE='__ARCHIVE__'; KEEP=__KEEP__
UNIT=gamespace-api
NEW="$ROOT/releases/$REL"
trap 'rm -f "$ARCHIVE"' EXIT
OLD=$(readlink "$ROOT/current" || true)
mkdir -p "$NEW"
tar -xzf "$ARCHIVE" -C "$NEW" --no-same-owner
chmod -R u=rwX,go=rX "$NEW"

point() { ln -sfn "$1" "$ROOT/current.tmp"; mv -Tf "$ROOT/current.tmp" "$ROOT/current"; }
# 重启服务，每秒检查一次；连续三次正常才算数，免得把刚起来就崩溃的当成好的
start() {
    systemctl restart "$UNIT" || return 1
    local n=0
    for _ in $(seq 1 15); do
        sleep 1
        case "$(curl -fsS --max-time 2 http://127.0.0.1:5175/api/health 2>/dev/null || true)" in
            *'"ok":true'*) n=$((n + 1)); if [ $n -ge 3 ]; then return 0; fi ;;
            *) n=0 ;;
        esac
    done
    return 1
}

point "$NEW"
if ! systemctl cat "$UNIT" >/dev/null 2>&1; then
    echo "OK: files are in place, but $UNIT.service is not installed yet (see DEPLOY.md, step 7)"
elif start; then
    echo "OK: $UNIT $REL is live"
else
    echo "!!! $REL did not start, recent logs:"
    journalctl -u "$UNIT" -n 20 --no-pager || true
    if [ -n "$OLD" ] && [ -d "$OLD" ]; then
        point "$OLD"
        if start; then echo "!!! rolled back to ${OLD##*/}"; else echo "!!! rolled back to ${OLD##*/}, but it is not healthy either"; fi
        rm -rf -- "$NEW"
    fi
    exit 1
fi
cd "$ROOT/releases" && ls -1 | sort | head -n -"$KEEP" | xargs -r rm -rf --
'@
  $remoteScript = $remoteScript.Replace('__ROOT__', $ApiRoot).Replace('__REL__', $release).Replace('__ARCHIVE__', $remoteArchive).Replace('__KEEP__', "$Keep").Replace("`r", '')
  $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($remoteScript))
  try {
    Write-Step "上传到 ${Server}:$remoteArchive"
    Invoke-Remote 'scp' @($archive, "${Server}:$remoteArchive")
    Write-Step "切换服务器上的后端 → $release"
    Invoke-Remote 'ssh' @($Server, "echo $encoded | base64 -d | bash")
  } finally { Remove-Item $archive -ErrorAction SilentlyContinue }
  Write-Step '完成'
  return
}

# 1. 构建
if (-not $SkipBuild) {
  Write-Step '构建 dist/'
  Invoke-Checked 'npm' @('run', 'build')
}
$dist = Join-Path $projectRoot 'dist'
if (-not (Test-Path (Join-Path $dist 'index.html'))) {
  throw "找不到 $dist\index.html，请先运行 npm run build"
}

# 2. 打包（Windows 10/11 自带 tar）
$release = Get-Date -Format 'yyyyMMdd-HHmmss'
$archive = Join-Path ([IO.Path]::GetTempPath()) "gamespace-$release.tgz"
Write-Step "打包 dist/ → $archive"
Invoke-Checked 'tar' @('-czf', $archive, '-C', $dist, '.')
$sizeKB = [math]::Round((Get-Item $archive).Length / 1KB)
Write-Host "    $sizeKB KB"

# 3. 上传
$remoteArchive = "/tmp/gamespace-$release.tgz"
Write-Step "上传到 ${Server}:$remoteArchive"
Invoke-Remote 'scp' @($archive, "${Server}:$remoteArchive")

# 4. 在服务器上解压并切换版本
$remoteScript = @'
set -e
ROOT='__ROOT__'
REL='__REL__'
ARCHIVE='__ARCHIVE__'
KEEP=__KEEP__
mkdir -p "$ROOT/releases/$REL"
tar -xzf "$ARCHIVE" -C "$ROOT/releases/$REL"
chmod -R u=rwX,go=rX "$ROOT/releases/$REL"
# 先建临时软链接再 mv -T 覆盖：切换是原子的，访客不会看到半新半旧的文件
ln -sfn "$ROOT/releases/$REL" "$ROOT/current.tmp"
mv -Tf "$ROOT/current.tmp" "$ROOT/current"
rm -f "$ARCHIVE"
# 只保留最近 KEEP 个版本。目录名就是发布时间，按名字排序即可
# （不能按修改时间排：tar 解压会还原打包时的时间，同一个包发布两次时会误删正在使用的版本）
cd "$ROOT/releases" && ls -1 | sort | head -n -"$KEEP" | xargs -r rm -rf --
echo "OK: current -> releases/$REL"
exit 0
'@
$remoteScript = $remoteScript.Replace('__ROOT__', $Root).Replace('__REL__', $release).Replace('__ARCHIVE__', $remoteArchive).Replace('__KEEP__', "$Keep")
$remoteScript = $remoteScript -replace "`r", ''
# 用 base64 传输脚本，避开 Windows PowerShell 给原生命令传参时对引号 / 换行的处理问题
$encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($remoteScript))
Write-Step "切换服务器上的 current → releases/$release"
if ($DryRun) {
  Write-Host '    [dry-run] 将在服务器上执行：' -ForegroundColor DarkGray
  $remoteScript.Split("`n") | ForEach-Object { Write-Host "      $_" -ForegroundColor DarkGray }
}
Invoke-Remote 'ssh' @($Server, "echo $encoded | base64 -d | bash")

Remove-Item $archive -ErrorAction SilentlyContinue
Write-Step '完成'
