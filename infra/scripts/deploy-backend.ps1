<#
.SYNOPSIS
Builds the ESM Lambda package and deploys infra/sam_template_prod.json using AWS SAM CLI.
#>
[CmdletBinding()]
param(
  [ValidateSet("dev", "staging", "prod")]
  [string]$StageName = "prod",
  [string]$Region = "ap-south-1",
  [string]$StackName = "cspl-doctor-appointment-prod",
  [Parameter(Mandatory = $true)]
  [string]$AppSecretsArn,
  [string]$AppSecretsKmsKeyArn = "",
  [Parameter(Mandatory = $true)]
  [string]$RazorpayKeyId,
  [Parameter(Mandatory = $true)]
  [string]$SesFromEmail,
  [string]$SesIdentityArn = "",
  [ValidateSet("ses", "brevo")]
  [string]$EmailDeliveryProvider = "brevo",
  [ValidateSet("true", "false")]
  [string]$EnableNotificationEmails = "true",
  [string]$AllowedCorsOrigin = "https://doctor-appointment.example.com",
  [string]$AwsProfile = "",
  [switch]$NoConfirm
)

$ErrorActionPreference = "Stop"

function Resolve-AwsCli {
  $cmd = Get-Command aws -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $defaultExe = "C:\Program Files\Amazon\AWSCLIV2\aws.exe"
  if (Test-Path $defaultExe) { return $defaultExe }
  throw "AWS CLI v2 not found. Install AWS CLI v2 and authenticate with 'aws login' or 'aws configure'."
}

function Resolve-SamCli {
  $cmd = Get-Command sam -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $defaultCmd = "C:\Program Files\Amazon\AWSSAMCLI\bin\sam.cmd"
  if (Test-Path $defaultCmd) { return $defaultCmd }
  throw "AWS SAM CLI ('sam') not found. Install it via 'winget install Amazon.SAM-CLI' and open a new terminal."
}

if ($RazorpayKeyId -match "^rzp_live_" -or $RazorpayKeyId -notmatch "^rzp_test_[A-Za-z0-9]+$") {
  throw "RazorpayKeyId must be a valid Razorpay Test Mode key ID matching ^rzp_test_[A-Za-z0-9]+$."
}

$SesFromEmail = $SesFromEmail.Trim().ToLowerInvariant()
if ($SesFromEmail -notmatch "^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$") {
  throw "SesFromEmail must be a plain lowercase email address without display names or spaces."
}

$parsedCorsOrigins = @(
  $AllowedCorsOrigin -split "," |
    ForEach-Object { $_.Trim().TrimEnd("/") } |
    Where-Object { $_ -ne "" }
)
if ($parsedCorsOrigins.Count -eq 0) {
  throw "AllowedCorsOrigin must contain at least one valid http:// or https:// origin."
}
foreach ($origin in $parsedCorsOrigins) {
  if ($origin -notmatch "^https?://[^/\s,]+$") {
    throw "Invalid CORS origin '$origin'. Use scheme + host (+ optional port) without path or spaces."
  }
}
$AllowedCorsOrigin = $parsedCorsOrigins -join ","

$awsExe = Resolve-AwsCli
$samExe = Resolve-SamCli

$awsArgs = @("--region", $Region)
if ($AwsProfile) { $awsArgs += @("--profile", $AwsProfile) }

$prevEap = $ErrorActionPreference
$ErrorActionPreference = "Continue"
$identityOut = & $awsExe @awsArgs sts get-caller-identity --output json 2>&1
$identityExit = $LASTEXITCODE
$ErrorActionPreference = $prevEap
if ($identityExit -ne 0) {
  throw "AWS authentication check failed. Run 'aws login' or 'aws configure' first.`n$identityOut"
}

$infraDir = Resolve-Path (Join-Path $PSScriptRoot "..")
$backendDir = Resolve-Path (Join-Path $infraDir "..\backend")
$templateFile = Join-Path $infraDir "sam_template_prod.json"
$samConfigFile = Join-Path $infraDir "samconfig.toml"

Write-Host "Packaging backend Lambda ESM bundle..."
& npm --prefix $backendDir run package:lambda
if ($LASTEXITCODE -ne 0) {
  throw "Backend Lambda packaging failed."
}

Push-Location $infraDir
try {
  Write-Host "Validating SAM template..."
  $validateArgs = @("validate", "-t", $templateFile, "--region", $Region)
  if ($AwsProfile) { $validateArgs += @("--profile", $AwsProfile) }
  & $samExe @validateArgs
  if ($LASTEXITCODE -ne 0) {
    throw "SAM template validation failed."
  }

  $paramMap = [ordered]@{
    StageName             = $StageName
    AllowedCorsOrigin     = $AllowedCorsOrigin
    SesFromEmail          = $SesFromEmail
    SesIdentityArn        = $SesIdentityArn
    EmailDeliveryProvider    = $EmailDeliveryProvider
    EnableNotificationEmails = $EnableNotificationEmails
    RazorpayKeyId            = $RazorpayKeyId
    AppSecretsArn         = $AppSecretsArn
  }
  if ($AppSecretsKmsKeyArn) {
    $paramMap.AppSecretsKmsKeyArn = $AppSecretsKmsKeyArn
  }

  $tempParamsFile = Join-Path ([System.IO.Path]::GetTempPath()) ("sam-params-" + [guid]::NewGuid().ToString("N") + ".yaml")
  try {
    $yamlLines = foreach ($entry in $paramMap.GetEnumerator()) {
      $escaped = ([string]$entry.Value).Replace("\", "\\").Replace('"', '\"')
      '{0}: "{1}"' -f $entry.Key, $escaped
    }
    [System.IO.File]::WriteAllText(
      $tempParamsFile,
      ($yamlLines -join "`n") + "`n",
      (New-Object System.Text.UTF8Encoding($false))
    )

    $deployArgs = @(
      "deploy",
      "--template-file", $templateFile,
      "--config-file", $samConfigFile,
      "--stack-name", $StackName,
      "--region", $Region,
      "--parameter-overrides", "file://$tempParamsFile"
    )

    if ($AwsProfile) { $deployArgs += @("--profile", $AwsProfile) }
    if ($NoConfirm) { $deployArgs += "--no-confirm-changeset" }

    Write-Host "Deploying stack '$StackName' to region '$Region'..."
    & $samExe @deployArgs
    if ($LASTEXITCODE -ne 0) {
      throw "SAM deployment failed."
    }
  } finally {
    Remove-Item -Path $tempParamsFile -Force -ErrorAction SilentlyContinue
  }

  Write-Host ""
  Write-Host "Stack outputs:"
  & $awsExe @awsArgs cloudformation describe-stacks `
    --stack-name $StackName `
    --query "Stacks[0].Outputs[].{Key:OutputKey,Value:OutputValue}" `
    --output table
} finally {
  Pop-Location
}
