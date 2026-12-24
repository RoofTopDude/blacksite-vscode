---
name: scenes-and-sound
description: >
  Making things that move, are 3D, or are heard: scenes and cinematics built shot by shot with the
  user, camera moves, sound effects, soundtracks of several tracks, and 3D models, as previews the
  user can play and comment on and as finished files. Use for animation, a cinematic, a 3D scene or
  model, a sound effect or music, or comparing several of any of them.
version: 1
---

# Scenes and sound

A `script` preview can hold a lit 3D scene with a moving camera and a mixed soundtrack. The same
source is the rough sketch on a question card, the sheet of pictures you look at, and the finished
video. Nothing needs installing: `three` and its add-ons are there in every workspace.

## A stage

```ts
import * as THREE from "three";
import { stage } from "blacksite/stage";

const renderer = new THREE.WebGLRenderer({ antialias: true });
const scene = new THREE.Scene();
scene.background = new THREE.Color("#1a2230");
const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 100);
const box = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ color: "#e0a458" }));
scene.add(box, new THREE.HemisphereLight("#cfe0ff", "#3a2a1a", 3));

stage({
  duration: 6,
  shots: [{ name: "Wide", at: 0 }, { name: "Push in", at: 3 }],
  view: renderer.domElement,
  resize({ width, height, pixelRatio }) {
    renderer.setPixelRatio(pixelRatio);
    renderer.setSize(width, height);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
  },
  draw(t, { shot, shotProgress }) {
    box.rotation.y = t * 0.6;
    camera.position.set(0, 1.4, shot === "Wide" ? 7 : 7 - 3.5 * shotProgress);
    camera.lookAt(box.position);
    renderer.render(scene, camera);
  },
});
```

`draw(t)` draws moment `t` from `t` alone, because any moment can be asked for in any order: the
user scrubs, you look at single moments, and a video is drawn frame by frame. A clock,
`requestAnimationFrame`, `Math.random()` or a value that grows with each call breaks that. Use a
seeded random. For what depends on its own past, such as particles or physics, give `step(dt)` and
`reset()`, and the stage replays them.

Without `view` the stage makes a canvas for 2D drawing. SVG and ordinary elements work as `view`
too. `aspect` is 16/9 unless given (2.39 for film, 9/16 for a phone). `sound({ … })` from the same
module is a stage for sound alone. A preview has one stage.

## Building it with the user, shot by shot

1. **The story.** For more than a couple of shots, put a `storyboard` block in the plan: what
   happens in each shot, how long it lasts, what is heard. Name library items in its `library` and
   the plan draws them.
2. **The shots, rough.** Grey boxes, one light, the real camera and the real timing. Offer two or
   three ways to film a shot as options on a `question_card`: they play next to each other. Rough
   is right here, because what is being chosen is where the camera is and how fast it moves.
3. **The look.** Materials, light, sky and colour, on a shot that is already agreed.
4. **The sound.** Each effect compared on its own, then all of them mixed under the picture.
5. **The finished piece.** `ui_preview_export` writes the video from the source the user saw.

A user can stop a preview anywhere and comment on that moment. It comes back as
`Slow at 0:03.5 (Push in): too close`, which names the option, the time and the shot.

## Keep the parts apart

A scene in one long script has to be written again for every change. Modules at
`.blacksite/library/<name>.ts` are imported as `library/<name>` by every preview, so one holds the
set, one the camera moves, one the sounds, and each option on a card is a few lines that use them
differently. Changing the light in the set changes it in every shot. They stay for the next session,
and `library_find` lists them with everything the user has been shown and chose.

This is also where your own tools go: a camera rig, a crowd, a footstep that takes the surface as an
argument, a sheet comparing ten variations. When you want the same thing a second time, make it one
of these.

`reference/scenes.md` builds a three-shot sequence this way, with camera moves, light, particles and
titles.

## Look and listen before the user does

`ui_preview_render` returns two moments of every shot on one sheet; `at` picks others. Two moments
of a shot that look the same mean the camera did not move. The sound comes back as a waveform, a
spectrogram and measurements of the mix and of each track, and as sound if you can hear. `findings`
lists what is probably wrong: a picture of one flat colour, a silent track, a clipped mix, an effect
that starts late, a model a hundred times the size of the others.

`facts()` on a stage hands back numbers of your own, such as a position or a count, for checking
what a picture cannot show.

## Several at once

- **Sounds together:** `tracks`, each with a `name`, `at`, `gain`, `pan`, fades, and either `render`
  (built in code) or `src` (an imported file). The user can mute any of them, and each is measured.
- **Sounds to choose between:** `sound({ snippets: [...] })` plays one at a time, or one `audio`
  preview per option on a card.
- **Files as they are:** `audio` and `model` previews take a list of paths, one to a line.
- **Models in one scene:** `await loadModels({ Crate: crateUrl, Lamp: lampUrl })` from
  `blacksite/models`. `showModels` puts any number side by side, apart and then to scale.

`reference/sound.md` has effects, ambience and mixing. `reference/models.md` has loading, animating,
building and saving models.

## Files

`ui_preview_export` saves `.mp4` or `.webm` with sound, `.png` or `.jpg` of one moment, `.wav`, and
`.glb`. `{name}` in the file name saves each track or model to its own file. That is how a sound or
model made in code becomes an asset the project can load.

Other tools can make the files too. If Blender or ffmpeg is installed, or an MCP server generates
sounds, video or models, use it: what an MCP server returns is saved under
`.blacksite/scratch/received/`, and its path goes straight into a preview.
