<#
.SYNOPSIS
Creates or updates the KMS-encrypted AWS Secrets Manager secret required by infra/sam_template_prod.json.

.DESCRIPTION
Generates strong 256-bit (64-hex-char) OTP HMAC and session encryption secrets when omitted,
creates or reuses a rotating customer-managed KMS key, stores the JSON payload safely in
AWS Secrets Manager without printing secrets or committing files, and outputs AppSecretsArn
and AppSecretsKmsKeyArn.
#>
[CmdletBinding()]
param(
  [ValidateSet("dev", "staging", "prod")]
  [string]$StageName = "prod",
  [string]$Region = "ap-south-1",
  [string]$SecretName = "",
  [string]$KmsAlias = "",
  [string]$RazorpayKeySecret = $env:RAZORPAY_KEY_SECRET,
  [string]$RazorpayWebhookSecret = $env:RAZORPAY_WEBHOOK_SECRET,
  [string]$OtpHmacSecret = $env:OTP_HMAC_SECRET,
  [string]$SessionEncryptionKey = $env:SESSION_ENCRYPTION_KEY,
  [string]$BrevoApiKey = $env:BREVO_API_KEY,
  [string]$BrevoSenderEmail = $env:BREVO_SENDER_EMAIL,
  [string]$BrevoSenderName = $env:BREVO_SENDER_NAME,
  [string]$AwsProfile = ""
)

$ErrorActionPreference = "Stop"

function Resolve-AwsCli {
  $cmd = Get-Command aws -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $defaultExe = "C:\Program Files\Amazon\AWSCLIV2\aws.exe"
  if (Test-Path $defaultExe) { return $defaultExe }
  throw "AWS CLI v2 not found. Install AWS CLI v2 and authenticate with 'aws login' or 'aws configure'."
}

function New-HexSecret {
  param([int]$ByteLength = 32)
  $bytes = New-Object byte[] $ByteLength
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $rng.GetBytes($bytes)
  } finally {
    $rng.Dispose()
  }
  return ([System.BitConverter]::ToString($bytes) -replace "-", "").ToLowerInvariant()
}

function Read-SecretIfMissing {
  param(
    [string]$CurrentValue,
    [string]$PromptLabel,
    [int]$MinLength = 16
  )
  $trimmed = if ($null -eq $CurrentValue) { "" } else { $CurrentValue.Trim() }
  if (-not $trimmed) {
    $secure = Read-Host -Prompt $PromptLabel -AsSecureString
    $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try {
      $trimmed = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr).Trim()
    } finally {
      [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
  }
  if ($trimmed.Length -lt $MinLength) {
    throw "$PromptLabel must be at least $MinLength characters."
  }
  return $trimmed
}

function Read-OptionalSecret {
  param(
    [string]$CurrentValue,
    [string]$PromptLabel,
    [int]$MinLength = 16
  )
  $trimmed = if ($null -eq $CurrentValue) { "" } else { $CurrentValue.Trim() }
  if (-not $trimmed) {
    $secure = Read-Host -Prompt "$PromptLabel (optional; press Enter to skip)" -AsSecureString
    $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try {
      $trimmed = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr).Trim()
    } finally {
      [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
  }
  if ($trimmed -and $trimmed.Length -lt $MinLength) {
    throw "$PromptLabel must be at least $MinLength characters when supplied."
  }
  return $trimmed
}

$awsExe = Resolve-AwsCli
if (-not $SecretName) { $SecretName = "doctor-appointment/$StageName/app-secrets" }
if (-not $KmsAlias) { $KmsAlias = "alias/doctor-appointment-$StageName-secrets" }

$awsBaseArgs = @("--region", $Region)
if ($AwsProfile) { $awsBaseArgs += @("--profile", $AwsProfile) }

# Verify active AWS credentials before mutating resources
$prevEap = $ErrorActionPreference
$ErrorActionPreference = "Continue"
$identityJson = & $awsExe @awsBaseArgs sts get-caller-identity --output json 2>&1
$identityExit = $LASTEXITCODE
$ErrorActionPreference = $prevEap
if ($identityExit -ne 0) {
  throw "AWS authentication check failed. Run 'aws login' or 'aws configure' first.`n$identityJson"
}

function Invoke-AwsOptionalQuery {
  param([string[]]$AwsArguments)
  $prev = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $output = & $awsExe @AwsArguments 2>$null
    return @{ ExitCode = $LASTEXITCODE; Output = ($output | Out-String).Trim() }
  } finally {
    $ErrorActionPreference = $prev
  }
}

$rzpKeySecret = Read-SecretIfMissing -CurrentValue $RazorpayKeySecret -PromptLabel "Razorpay Test Key Secret (RAZORPAY_KEY_SECRET)" -MinLength 16
$rzpWebhookSecret = Read-SecretIfMissing -CurrentValue $RazorpayWebhookSecret -PromptLabel "Razorpay Webhook Secret (RAZORPAY_WEBHOOK_SECRET)" -MinLength 16
$resolvedBrevoApiKey = Read-OptionalSecret -CurrentValue $BrevoApiKey -PromptLabel "Brevo SMTP/API Key (BREVO_API_KEY)" -MinLength 16
$resolvedBrevoSenderEmail = if ($null -eq $BrevoSenderEmail) { "" } else { $BrevoSenderEmail.Trim().ToLowerInvariant() }
if ($resolvedBrevoSenderEmail -and $resolvedBrevoSenderEmail -notmatch "^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$") {
  throw "BrevoSenderEmail must be a valid email address when supplied."
}
$resolvedBrevoSenderName = if ($null -eq $BrevoSenderName) { "" } else { $BrevoSenderName.Trim() }

if ([string]::IsNullOrWhiteSpace($OtpHmacSecret)) {
  $OtpHmacSecret = New-HexSecret -ByteLength 32
} else {
  $OtpHmacSecret = $OtpHmacSecret.Trim()
  if ($OtpHmacSecret.Length -lt 32) {
    throw "OTP_HMAC_SECRET must be at least 32 characters when explicitly supplied."
  }
}

if ([string]::IsNullOrWhiteSpace($SessionEncryptionKey)) {
  $SessionEncryptionKey = New-HexSecret -ByteLength 32
} else {
  $SessionEncryptionKey = $SessionEncryptionKey.Trim()
  if ($SessionEncryptionKey.Length -lt 32) {
    throw "SESSION_ENCRYPTION_KEY must be at least 32 characters when explicitly supplied."
  }
}

# Ensure rotating customer-managed KMS key exists
$kmsKeyArn = ""
$describeAlias = Invoke-AwsOptionalQuery -AwsArguments ($awsBaseArgs + @("kms", "describe-key", "--key-id", $KmsAlias, "--query", "KeyMetadata.Arn", "--output", "text"))
if ($describeAlias.ExitCode -eq 0 -and $describeAlias.Output -and $describeAlias.Output -ne "None") {
  $kmsKeyArn = $describeAlias.Output
} else {
  Write-Host "Creating KMS key and alias '$KmsAlias' in $Region..."
  $kmsKeyArn = (& $awsExe @awsBaseArgs kms create-key `
    --description "Doctor Appointment secrets key ($StageName)" `
    --query "KeyMetadata.Arn" --output text).Trim()
  if ($LASTEXITCODE -ne 0 -or -not $kmsKeyArn) {
    throw "Failed to create KMS key for Secrets Manager."
  }
  & $awsExe @awsBaseArgs kms enable-key-rotation --key-id $kmsKeyArn | Out-Null
  if ($LASTEXITCODE -ne 0) {
    throw "Failed to enable key rotation on KMS key '$kmsKeyArn'."
  }
  & $awsExe @awsBaseArgs kms create-alias --alias-name $KmsAlias --target-key-id $kmsKeyArn | Out-Null
  if ($LASTEXITCODE -ne 0) {
    throw "Failed to create KMS alias '$KmsAlias' for key '$kmsKeyArn'."
  }
}

$secretMap = [ordered]@{
  razorpayKeySecret     = $rzpKeySecret
  razorpayWebhookSecret = $rzpWebhookSecret
  otpHmacSecret         = $OtpHmacSecret
  sessionEncryptionKey  = $SessionEncryptionKey
}
if ($resolvedBrevoApiKey) {
  $secretMap.brevoApiKey = $resolvedBrevoApiKey
}
if ($resolvedBrevoSenderEmail) {
  $secretMap.brevoSenderEmail = $resolvedBrevoSenderEmail
}
if ($resolvedBrevoSenderName) {
  $secretMap.brevoSenderName = $resolvedBrevoSenderName
}
$secretPayload = $secretMap | ConvertTo-Json -Compress

$tempFile = [System.IO.Path]::GetTempFileName()
try {
  [System.IO.File]::WriteAllText($tempFile, $secretPayload, (New-Object System.Text.UTF8Encoding($false)))

  $existingSecret = Invoke-AwsOptionalQuery -AwsArguments ($awsBaseArgs + @("secretsmanager", "describe-secret", "--secret-id", $SecretName, "--query", "ARN", "--output", "text"))
  if ($existingSecret.ExitCode -eq 0 -and $existingSecret.Output -and $existingSecret.Output -ne "None") {
    Write-Host "Updating existing Secrets Manager secret '$SecretName'..."
    & $awsExe @awsBaseArgs secretsmanager update-secret --secret-id $SecretName --kms-key-id $kmsKeyArn --secret-string "file://$tempFile" --output json | Out-Null
    if ($LASTEXITCODE -ne 0) {
      throw "Failed to update Secrets Manager secret '$SecretName'."
    }
    $secretArn = $existingSecret.Output
  } else {
    Write-Host "Creating Secrets Manager secret '$SecretName'..."
    $secretArn = (& $awsExe @awsBaseArgs secretsmanager create-secret `
      --name $SecretName `
      --description "Doctor Appointment runtime secrets ($StageName)" `
      --kms-key-id $kmsKeyArn `
      --secret-string "file://$tempFile" `
      --query "ARN" --output text).Trim()
    if ($LASTEXITCODE -ne 0 -or -not $secretArn) {
      throw "Failed to create Secrets Manager secret '$SecretName'."
    }
  }
} finally {
  if (Test-Path $tempFile) {
    [System.IO.File]::WriteAllBytes($tempFile, (New-Object byte[] 256))
    Remove-Item -Path $tempFile -Force -ErrorAction SilentlyContinue
  }
}

Write-Host ""
Write-Host "Secrets Manager bootstrap complete (secret values were not printed):"
Write-Host "  AppSecretsArn=$secretArn"
Write-Host "  AppSecretsKmsKeyArn=$kmsKeyArn"
