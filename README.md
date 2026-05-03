# Raycast Soundboard

A Raycast extension for instant local sound playback from a searchable command list.

## Product Goal

Raycast Soundboard lets you trigger short local audio clips instantly from Raycast search/list, optimized for low latency and reliable playback.

## MVP Scope

### In Scope

- Import and manage local clips
- Search/filter and one-action playback from Raycast list
- Favorite/pin clips
- Basic metadata: title, tags, category, file path, volume
- Optional stop-all and replay-last actions

### Out of Scope (MVP)

- Virtual microphone routing
- In-app recording/editor
- Cloud sync/team sharing

## User Stories

- Add local sound files and organize them with tags/categories
- Type in Raycast and quickly play a clip in 1-2 actions
- Tune clip volume and mark favorites for faster access
- Stop currently playing audio immediately

## Development

```bash
npx ray dev
```

Use Raycast's extension development workflow to run and test commands locally.

Official quick start:
- [Create Your First Extension](https://developers.raycast.com/basics/create-your-first-extension)
