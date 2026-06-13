#!/bin/bash
echo "Building Elle for macOS..."
npm install && npx electron-builder --mac
echo "Done! Check dist/ folder."
