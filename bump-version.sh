#!/bin/sh
# bump-version.sh — run before each deploy.
#
# GitHub Pages lets browsers reuse files for 10 minutes without checking for updates.
# Without this, a freshly loaded page can run with an older cached game.js or style.css.
# Every local .js / .css link (and the About page's demo frames) carries ?v=VERSION;
# this script sets VERSION to the current time, so each deploy gets new URLs.
#
# Usage:  ./bump-version.sh
set -e
cd "$(dirname "$0")"
v=$(date +%Y%m%d%H%M%S)
for f in *.html; do
  # add ?v= to local .js/.css links that don't have one yet, then update every ?v= value
  sed -i '' -E \
    -e 's/(src|href)="([a-z]+\.(js|css))"/\1="\2?v=0"/g' \
    -e 's/\?v=[0-9]+/?v='"$v"'/g' \
    -e 's/(demo=[a-z0-9]+)(&v=[0-9]+)?"/\1\&v='"$v"'"/g' \
    "$f"
done
echo "Version set to $v"
