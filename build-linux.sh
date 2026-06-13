#!/bin/bash
echo "Building Elle for Linux..."
npm install && npx electron-builder --linux
echo "Done! Check dist/ folder for .AppImage and .deb"
