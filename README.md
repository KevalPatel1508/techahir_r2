# PulseQuiz

PulseQuiz is a modern live multiplayer quiz game for fast game nights. Hosts create a quiz, open a room, publish questions, and move the room forward. Players join with a short code, answer inside a server-controlled ten-second window, and see the leaderboard update in real time.

## Included

- React and Vite responsive interface
- Express API with JWT authentication and bcrypt password hashing
- Host dashboard and quiz builder with four options per question
- Player dashboard with room-code join flow
- Socket.IO waiting room, question broadcast, countdown, answer validation, scoring, and final results
- Reconnection-safe player records while a game is running
- Prisma PostgreSQL schema for users, quizzes, questions, options, games, answers, and leaderboard history
- Docker Compose services for PostgreSQL and Redis

## Run locally

1. Copy `.env.example` to `.env`.
2. Install dependencies.

   ```powershell
   cd client; npm install
   cd ../server; npm install
   ```

3. Start the supporting services when you want PostgreSQL and Redis available.

   ```powershell
   docker compose up -d
   ```

4. Apply the Prisma schema when using PostgreSQL.

   ```powershell
   cd server
   npx prisma generate --schema ../database/schema.prisma
   npx prisma db push --schema ../database/schema.prisma
   ```

5. Run the server and client in separate terminals.

   ```powershell
   cd server; npm run dev
   cd client; npm run dev
   ```

The client uses `http://localhost:4000` by default. Set `VITE_API_URL` if the API is hosted elsewhere.

## Game workflow

Hosts register with the Host role, create a quiz, launch a room, and share the six-character code. Players register as Players and enter that code. The host starts the game and advances after each round. The backend owns the deadline, rejects late or duplicate answers, and broadcasts a sanitized question plus the live leaderboard.

Correct-answer scoring uses `1000 - (response time in seconds × 80)` with a floor of zero. Incorrect answers receive zero points. The client countdown is only a display of the server deadline.

## Scalability direction

The first implementation keeps game state in memory so it is easy to run and understand locally. The Prisma schema is ready for persistent data. For a multi-instance deployment, move the game maps to Redis, add the Socket.IO Redis adapter, run multiple Node processes behind Nginx, and keep PostgreSQL as the permanent store. Load testing is required before making any concurrency claim.
