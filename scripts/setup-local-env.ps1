# Local development setup for AgentCompiler (Windows, native PostgreSQL 17).
# Needs only the "postgres" password from the PostgreSQL installer. Everything else is generated on
# this machine and written to .env (git-ignored). No secret is printed except your two app sign-in
# passwords, shown once at the end.
#
# Run from the project folder in a NEW PowerShell window:
#   powershell -ExecutionPolicy Bypass -File .\scripts\setup-local-env.ps1
#
# Re-running is safe. It never drops or empties anything:
#   - If .env exists, it stops before touching PostgreSQL (nothing changes).
#   - If .env is missing: it creates the two roles, or resets their passwords to new generated values
#     if they already exist; it creates the two databases if missing, and leaves existing ones and
#     their data alone; then it writes a new .env with the new passwords.

$ErrorActionPreference = 'Stop'
$ProjectDir = Split-Path -Parent $PSScriptRoot
Set-Location $ProjectDir

function Read-Secret([string]$Prompt) {
  $secure = Read-Host -AsSecureString $Prompt
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

# base64url: only letters, digits, - and _, so it is safe in SQL literals and URLs.
function New-Secret { return (node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))").Trim() }

# The postgres password is typed by hand and may contain characters like @ or #.
function Enc([string]$Value) { return [uri]::EscapeDataString($Value) }

function Invoke-Psql([string]$Sql, [string]$Db = 'postgres') {
  $out = psql -U postgres -h localhost -d $Db -v ON_ERROR_STOP=1 -tAc $Sql
  # The SQL is not included in the error: for CREATE/ALTER ROLE it contains a password.
  if ($LASTEXITCODE -ne 0) { throw 'psql failed (see the PostgreSQL error above).' }
  return ($out | Out-String).Trim()
}

# 1. Checks
if (Test-Path '.env') { Write-Host '.env already exists. Rename or delete it first, then run this again.'; exit 1 }
foreach ($cmd in 'psql', 'node') {
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
    Write-Host "$cmd not found. For psql, add C:\Program Files\PostgreSQL\17\bin to PATH and open a NEW terminal."
    exit 1
  }
}

# 2. Your two sign-in accounts (the person who starts a run can't approve it, so you need two)
$ownerEmail    = Read-Host 'Email for your main account (owner/builder), e.g. me@example.com'
$approverEmail = Read-Host 'Email for your approver account (must be different), e.g. approver@example.com'
if ($ownerEmail -eq $approverEmail) { Write-Host 'The two emails must be different.'; exit 1 }
$ownerSeedPass    = New-Secret
$approverSeedPass = New-Secret
# (Asked before anything in the database changes, so a typo can't leave roles with lost passwords.)

# 3. Connect as postgres
$pgPass = Read-Secret 'Password for the "postgres" user (from the PostgreSQL installer)'
$env:PGPASSWORD = $pgPass
try {
  try { Invoke-Psql 'SELECT 1' | Out-Null }
  catch { Write-Host 'Could not connect as postgres. Check the password and that the PostgreSQL service is running.'; exit 1 }

  # 4. Roles (create, or reset the password if they already exist)
  $ownerPass = New-Secret
  $appPass   = New-Secret
  foreach ($pair in @(@('agentcompiler_owner', $ownerPass), @('app_user', $appPass))) {
    $exists = Invoke-Psql "SELECT count(*) FROM pg_roles WHERE rolname = '$($pair[0])'"
    if ($exists -eq '0') {
      Invoke-Psql "CREATE ROLE $($pair[0]) WITH LOGIN PASSWORD '$($pair[1])'" | Out-Null
      Write-Host "Created role $($pair[0])."
    } else {
      Invoke-Psql "ALTER ROLE $($pair[0]) WITH LOGIN PASSWORD '$($pair[1])'" | Out-Null
      Write-Host "Role $($pair[0]) existed; password reset."
    }
  }

  # 5. Databases
  foreach ($db in 'agentcompiler_dev', 'agentcompiler_test') {
    $exists = Invoke-Psql "SELECT count(*) FROM pg_database WHERE datname = '$db'"
    if ($exists -eq '0') {
      Invoke-Psql "CREATE DATABASE $db OWNER agentcompiler_owner" | Out-Null
      Write-Host "Created database $db."
    } else {
      Write-Host "Database $db already exists."
    }
  }
} finally { Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue }


# 6. Write .env (UTF-8 without BOM, which Node's .env loader expects)
$lines = @(
  '# Local development. Created by scripts/setup-local-env.ps1. Never commit this file.',
  'NODE_ENV=development',
  'PORT=3000',
  'LOG_LEVEL=info',
  '',
  "DATABASE_URL=postgres://app_user:$appPass@localhost:5432/agentcompiler_dev",
  "DATABASE_URL_MIGRATIONS=postgres://agentcompiler_owner:$ownerPass@localhost:5432/agentcompiler_dev",
  "APP_USER_PASSWORD=$appPass",
  '',
  'SEED_WORKSPACE_NAME=AgentCompiler',
  "SEED_OWNER_EMAIL=$ownerEmail",
  "SEED_OWNER_PASSWORD=$ownerSeedPass",
  "SEED_APPROVER_EMAIL=$approverEmail",
  "SEED_APPROVER_PASSWORD=$approverSeedPass",
  '',
  'TRUST_PROXY_HOPS=0',
  '',
  "TEST_DATABASE_URL=postgres://postgres:$(Enc $pgPass)@localhost:5432/agentcompiler_test",
  '',
  "SESSION_SECRET=$(New-Secret)",
  "VISITOR_HASH_SALT=$(New-Secret)",
  '',
  'LLM_PROVIDER=',
  'GEMINI_API_KEY=',
  'GROQ_API_KEY='
)
$path = Join-Path $ProjectDir '.env'
[IO.File]::WriteAllText($path, ($lines -join "`n") + "`n", (New-Object Text.UTF8Encoding $false))

Write-Host ''
Write-Host "Done. .env written to $path"
Write-Host ''
Write-Host 'Your app sign-in passwords (shown once; save them in a password manager, never paste them into a chat):'
Write-Host "  $ownerEmail    $ownerSeedPass"
Write-Host "  $approverEmail    $approverSeedPass"
