# 🏑 Dribble Hero

A field hockey trainer for home: a dribbling game that works like a rhythm game, plus two goalkeeper games.

- An **iPhone** lies on the floor in front of you with its camera pointing at the floor. It tracks the ball.
- An **iPad** shows the game. Gates scroll towards you and you steer the ball left and right to get through the gaps.
- The phone sends the ball's position to the iPad in real time over WebRTC (PeerJS). The free PeerJS cloud server is only used to pair the two devices. After that, data goes directly between them over your WiFi.

It's plain HTML/CSS/JS with no build step, so it runs on any static HTTPS host, such as GitHub Pages.

## Files

| File | What it does |
| --- | --- |
| `index.html` | Landing page: choose "camera" or "screen" |
| `game.html` / `game.js` | iPad screen: room code, menu, HUD, countdown, scoring, mouse/touch simulation |
| `dribble.js` | The dribble game (gates) |
| `keeper.js` | The goalkeeper games (angles and shots) |
| `sensor.html` / `sensor.js` | iPhone camera: colour tracking, lane calibration, sends `{x, y, conf, t}` |
| `common.js` | Shared helpers: PeerJS id prefix, room codes, localStorage, screen wake lock |
| `style.css` | Shared styles |

## How to play

1. On the iPad, open the site and tap **This is the screen (iPad)**. A 4-character room code appears.
2. On the iPhone, open the site, tap **This is the camera (iPhone)**, type the code, and tap **Connect + camera**. Allow camera access.
3. On the phone, **tap the ball** in the preview to pick its colour. Adjust the sliders until the ball is solid green and nothing else is purple.
4. Optional: tap **Draw crop box** and drag a box around the area where you dribble. Everything outside it (shoes, furniture, a sofa the same colour as the ball) is ignored.
5. Put the ball far left, in the centre and far right, and tap the matching **lane calibration** button each time.
6. On the iPad, choose the game, difficulty and mode, then tap **Start**. A 3-second countdown gives you time to get ready; there's one after **Resume** too.

Modes:
- **3 Lives**: each wall you hit costs a life.
- **Practice**: endless. Hitting a wall breaks your streak.
- **60 s**: score as many gates as you can in a minute.

Stats: score, streak, and **dribbles per second** (how often the ball's direction of travel reverses, over the last 3 s). The status pill shows the message rate and the measured round-trip latency. A big **BALL LOST** warning appears when the camera loses the ball.

You can try the games without the camera: in the menu, set **Input → Mouse / touch**.

## Goalkeeper games

The screen shows an overhead view of the goal and the D, with a big **position bar** along the bottom. The bar shows your sideways position (the yellow-green pill is how much you can block), the goal posts, and the target zone.

- **Keeper angles**: an attacker moves around the D and stops. Before they shoot, get onto the right angle: the line that splits the attacker's view of the two posts. You're scored when they shoot: on the angle = saved, off it = goal. **On angle** shows the share of the time you were in the right place. On Hard, the angle line and target zone only appear after each shot.
- **Keeper shots**: the attacker winds up (get set on the angle), then shoots at a random spot in the goal. Move to get your body in the way. **Save %** is shown live.

Setting up the camera for the keeper games:
- Put the phone on a tripod or shelf **2–3 m in front of you**, at about waist height, so it sees you across your whole range. The iPad goes next to it, so you face it like a shooter.
- Wear one **bright coloured marker** the camera can track: a bib, or coloured tape on the helmet or chest. Pick a colour that isn't in your kit or the room. Tap it on the preview to pick its colour, and use the crop box to hide anything else that colour.
- Calibrate with the lane buttons by standing at your far left, centre and far right. This calibration replaces the dribbling one, so recalibrate when you switch between dribbling and keeping.
- Smoothing makes the keeper glide but adds a little lag. Try both settings.

## Testing locally on a Mac

```bash
cd hockey-dribble   # this folder
python3 -m http.server 8000
```

- Game: <http://localhost:8000/game.html>. Choose **Input → Mouse / touch** and play with the mouse.
- Pairing test with two tabs: open <http://localhost:8000/sensor.html> in a second window, enter the code, tap **Connect + camera**, tick **Send a test value from this slider**, and drag the slider. The marker in the game moves. Make sure the game's Input is set to **Camera**.
- Pairing needs an internet connection, because it uses the PeerJS cloud server.
- Camera access only works on `localhost` or HTTPS. That's why the iPhone needs the deployed (HTTPS) site rather than `http://<your-mac-ip>:8000`.

## Deploying to GitHub Pages

```bash
gh repo create hockey-dribble --public --source=. --push
gh api -X POST repos/{owner}/hockey-dribble/pages -f "source[branch]=main" -f "source[path]=/"
```

The site goes live at `https://<your-username>.github.io/hockey-dribble/` after a minute or so. Every later `git push` to `main` redeploys it. The `.nojekyll` file tells Pages to serve the files as they are.

## Add to the iPad home screen

Open the game page in Safari, tap **Share → Add to Home Screen**, and launch it from there. It then runs full screen with no browser bars. Do the same on the iPhone with `sensor.html`. Turn on **rotation lock** on the iPad in landscape.

## Setting up the phone

- Place the phone **low**, in front of you and facing the area where you dribble, **tilted down at the floor**. Lean it against something or use a small tripod. The ball should stay in view across your whole left-to-right range.
- Use the rear camera (the default). The screen can face away; you only need it for setup.
- Keep the phone on charge. Tracking every frame uses battery, and the page keeps the screen awake.
- Recalibrate the lanes whenever you move the phone.

## Tips for good tracking

- An **orange ball** works much better than a white one. White matches socks, shoes, skirting boards and reflections.
- **Avoid white shoes** if you use a white ball. The tracker always picks the biggest matching blob.
- Use a **plain floor that contrasts** with the ball (dark carpet, mat, or wooden floor) and **even, bright lighting**. Avoid strong shadows and sunlight patches.
- If the ball flickers between found and lost, widen the brightness tolerance a little or lower the minimum blob size.
- If other things light up purple, narrow the hue and saturation tolerances.

## How it works (for tinkering)

- **Tracking** (`sensor.js`): each frame is drawn into a 160 px wide canvas and converted to HSV. Pixels close to the sampled colour are marked, and a flood fill finds the largest connected blob. Its centre (0..1) maps through the left/centre/right calibration to −1…+1. Confidence = blob size relative to 4× the minimum blob size.
- **Messages**: the sensor sends `{type:'pos', x, y, conf, area, t, rtt}` every frame. The game sends back `{type:'echo', t}`. The sensor computes the round trip from that and includes it in its next messages, so the iPad can display it.
- **Tunables** are constants at the top of `game.js` (speeds, gap widths, lanes, smoothing, thresholds) and `sensor.js` (processing width).
