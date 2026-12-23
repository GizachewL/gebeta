# Gebeta (ገበጣ) – Online Ethiopian Strategy Game

**Software by Gizachew Hatau**

Traditional Ethiopian board game with **full educational rules**, **winner rewards**, **accounts**, **skill matchmaking**, **real-time online multiplayer**, and **MongoDB**.

Repository: https://github.com/GizachewL/gebeta

## Features

- Full 2×6 Gebeta rules (multi-lap sowing, capture of fours, 3-pass end)
- Winner rewards: Elo rating + **+15 win bonus**, levels, leaderboard
- User accounts (register / login)
- Online matchmaking by skill
- Real-time multiplayer (Socket.IO)
- Local 2-player and vs AI
- In-app About, Rules, Rewards, Online instructions

## Quick start

```bash
npm install
export MONGODB_URI="mongodb+srv://USER:PASSWORD@cluster.mongodb.net/gebeta?retryWrites=true&w=majority"
npm start
```

Open http://localhost:3000

## Deploy (Render)

1. Connect this repo on https://render.com  
2. Build: `npm install` | Start: `node server.js`  
3. Env: `MONGODB_URI` = your Atlas string  
4. Deploy

## Credits

Traditional game: Ethiopian & Eritrean players.  
Software: **Gizachew Hatau**.

## License

MIT
