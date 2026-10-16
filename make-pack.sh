#!/bin/bash
# Usage : ./make-pack.sh   -> crée ../music-automation-AAAAMMJJ.zip
set -e
NOM="music-automation-$(date +%Y%m%d)"
cd "$(dirname "$0")"
zip -qr "../$NOM.zip" . \
  -x "node_modules/*" \
  -x "src/cache/covers/*" \
  -x "*.db" \
  -x "./*.log" "./*.bak" "./*backup*" \
  -x ".env" \
  -x ".git/*" \
  -x "data/*"  \
  -x "_old_versions/*"  \
  -x "make-pack.sh"
echo "OK : ../$NOM.zip ($(du -h "../$NOM.zip" | cut -f1))"