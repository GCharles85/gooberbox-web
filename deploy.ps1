<#
  Build the React app and publish it to S3 + invalidate CloudFront.
  Usage:  powershell -ExecutionPolicy Bypass -File .\deploy.ps1 -Bucket gooberbox-web -DistId E123ABC
  Requires AWS creds with s3:PutObject/DeleteObject/ListBucket on the bucket and
  cloudfront:CreateInvalidation on the distribution.
#>
param(
    [Parameter(Mandatory = $true)][string]$Bucket,
    [string]$DistId,            # CloudFront distribution id (optional; skips invalidation if omitted)
    [string]$Region = "us-east-1"
)
$ErrorActionPreference = 'Stop'
$aws = "C:\Program Files\Amazon\AWSCLIV2\aws.exe"
if (-not (Test-Path $aws)) { $aws = "aws" }
$root = $PSScriptRoot

Write-Host "Building..." -ForegroundColor Cyan
Push-Location $root
try {
    & npm run build
    if ($LASTEXITCODE -ne 0) { throw "npm build failed" }

    # Long-cache the fingerprinted assets; never cache index.html so new deploys show immediately.
    Write-Host "Syncing assets to s3://$Bucket ..." -ForegroundColor Cyan
    & $aws s3 sync "$root\dist" "s3://$Bucket" --region $Region --delete `
        --exclude "index.html" --cache-control "public,max-age=31536000,immutable"
    & $aws s3 cp "$root\dist\index.html" "s3://$Bucket/index.html" --region $Region `
        --cache-control "no-cache"

    if ($DistId) {
        Write-Host "Invalidating CloudFront $DistId ..." -ForegroundColor Cyan
        & $aws cloudfront create-invalidation --distribution-id $DistId --paths "/*" | Out-Null
    } else {
        Write-Host "No -DistId given; skipping CloudFront invalidation." -ForegroundColor Yellow
    }
    Write-Host "Done." -ForegroundColor Green
} finally { Pop-Location }
