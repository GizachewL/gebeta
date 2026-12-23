# Gebeta (ገበጣ) – Online Ethiopian Strategy Game

**Software by Gizachew Hatau**

Traditional Ethiopian board game with **accounts**, **skill matchmaking**, **real-time online multiplayer**, and **MongoDB** storage.

Repository: https://github.com/GizachewL/gebeta

## Features

- Authentic 2×6 Gebeta rules (multi-lap sowing, capture of fours)
- User accounts (register / login)
- Skill rating & levels: Beginner → Intermediate → Advanced → Expert → Master
- Online matchmaking by rating (±200)
- Real-time multiplayer (Socket.IO)
- Game history & leaderboard (MongoDB)
- Local 2-player and vs AI

## Quick start (local)

```bash
npm install
export MONGODB_URI="mongodb+srv://USER:PASSWORD@cluster.mongodb.net/gebeta?retryWrites=true&w=majority"
npm start
```

Open **http://localhost:3000**

## MongoDB Atlas setup

1. https://www.mongodb.com/cloud/atlas → free M0 cluster  
2. **Database Access** → create user  
3. **Network Access** → Allow Access from Anywhere (`0.0.0.0/0`)  
4. **Connect** → Drivers → copy URI and add `/gebeta` before `?`

## Deploy on Render (public URL)

1. Connect GitHub repo **GizachewL/gebeta** on https://render.com  
2. Build: `npm install` | Start: `node server.js`  
3. Env: `MONGODB_URI` = your Atlas string  
4. Deploy → open `*.onrender.com`

## How to play online

1. Register  
2. Click **Play Online**  
3. Second player (another browser/account) also clicks **Play Online**  
4. Play when matched  

## Credits

Traditional game: Ethiopian & Eritrean players.  
Software: **Gizachew Hatau**.

## License

MIT
