const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const fs = require('fs');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json());
// Serve static files from the current directory
app.use(express.static(__dirname));

// --- Persistence layer -----------------------------------------------------
// On Catalyst, accounts and games are stored in Catalyst Data Store (permanent,
// visible in the console). Locally we fall back to JSON files (dev convenience).

const isCatalyst = !!process.env.X_ZOHO_CATALYST_LISTEN_PORT;
let catalystSDK = null;
if (isCatalyst) {
    try {
        catalystSDK = require('zcatalyst-sdk-node');
    } catch (e) {
        console.error('zcatalyst-sdk-node not available:', e);
    }
}

const USERS_FILE = path.join(__dirname, 'users.json');
const GAMES_FILE = path.join(__dirname, 'games.json');

const TABLE_USERS = 'Users';
const TABLE_GAMES = 'Games';

function esc(s) {
    return String(s).replace(/'/g, "''");
}

function rowsFromZcql(res) {
    if (Array.isArray(res)) return res;
    const data = res && (res.data || res.rows);
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data.content)) return data.content;
    if (res && Array.isArray(res.content)) return res.content;
    return [];
}

function rowToUser(row) {
    return {
        username: row.USERNAME,
        passwordHash: row.PASSWORD_HASH,
        elo: Number(row.ELO || 1000),
        ROWID: row.ROWID
    };
}

function rowToGame(row) {
    let moves = row.MOVES;
    if (typeof moves === 'string') {
        try { moves = JSON.parse(moves); } catch (e) { moves = []; }
    }
    if (!Array.isArray(moves)) moves = [];
    return {
        id: row.GAME_ID,
        date: row.DATE,
        white: row.WHITE,
        black: row.BLACK,
        whiteElo: Number(row.WHITE_ELO || 0),
        blackElo: Number(row.BLACK_ELO || 0),
        winner: row.WINNER,
        moves
    };
}

function getZcqlApp(req) {
    if (!catalystSDK) return null;
    try {
        return catalystSDK.initialize(req, { scope: 'admin' });
    } catch (e) {
        console.error('Catalyst initialize failed:', e.message || e);
        return null;
    }
}

// Data Store: get one user by username
async function dsGetUser(req, username) {
    const zcqlApp = getZcqlApp(req);
    if (!zcqlApp) return null;
    const res = await zcqlApp
        .zcql()
        .executeZCQLQuery(`SELECT ROWID, USERNAME, PASSWORD_HASH, ELO FROM ${TABLE_USERS} WHERE UPPER(USERNAME)=UPPER('${esc(username)}')`);
    return rowsFromZcql(res).map(rowToUser)[0] || null;
}

// Data Store: create a user (returns existing :null / created elo)
async function dsCreateUser(req, username, passwordHash, elo) {
    const zcqlApp = getZcqlApp(req);
    if (!zcqlApp) return null;
    const datastore = zcqlApp.datastore();
    await datastore.table(TABLE_USERS).insertRow({
        USERNAME: username,
        PASSWORD_HASH: passwordHash,
        ELO: elo
    });
    return elo;
}

// Data Store: update a user's ELO (row must contain ROWID)
async function dsUpdateUserElo(req, username, newElo) {
    const zcqlApp = getZcqlApp(req);
    if (!zcqlApp) return false;
    const user = await dsGetUser(req, username);
    if (!user || !user.ROWID) return false;
    await zcqlApp.datastore().table(TABLE_USERS).updateRow({
        ROWID: user.ROWID,
        ELO: newElo
    });
    return true;
}

// Data Store: list all users (for the admin endpoint)
async function dsListUsers(req) {
    const zcqlApp = getZcqlApp(req);
    if (!zcqlApp) return null;
    const res = await zcqlApp
        .zcql()
        .executeZCQLQuery(`SELECT ROWID, USERNAME, PASSWORD_HASH, ELO FROM ${TABLE_USERS}`);
    return rowsFromZcql(res).map(rowToUser);
}

// Data Store: save a finished game
async function dsSaveGame(req, game) {
    const zcqlApp = getZcqlApp(req);
    if (!zcqlApp) return false;
    await zcqlApp.datastore().table(TABLE_GAMES).insertRow({
        GAME_ID: game.id,
        DATE: game.date,
        WHITE: game.white,
        BLACK: game.black,
        WHITE_ELO: game.whiteElo,
        BLACK_ELO: game.blackElo,
        WINNER: game.winner,
        MOVES: JSON.stringify(game.moves)
    });
    return true;
}

// Data Store: list games of a user
async function dsGetGames(req, username) {
    const zcqlApp = getZcqlApp(req);
    if (!zcqlApp) return null;
    const res = await zcqlApp
        .zcql()
        .executeZCQLQuery(`SELECT * FROM ${TABLE_GAMES} WHERE WHITE='${esc(username)}' OR BLACK='${esc(username)}'`);
    return rowsFromZcql(res).map(rowToGame);
}

// --- Local (file) fallbacks, used when not running on Catalyst --------------

function loadUsers() {
    try {
        if (!fs.existsSync(USERS_FILE)) {
            fs.writeFileSync(USERS_FILE, JSON.stringify({}));
        }
        return JSON.parse(fs.readFileSync(USERS_FILE, 'utf-8'));
    } catch (e) {
        console.error("Error loading users:", e);
        return {};
    }
}

function saveUsers(users) {
    try {
        fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 4));
    } catch (e) {
        console.error("Error saving users:", e);
    }
}

function loadGames() {
    try {
        if (!fs.existsSync(GAMES_FILE)) {
            fs.writeFileSync(GAMES_FILE, JSON.stringify([]));
        }
        return JSON.parse(fs.readFileSync(GAMES_FILE, 'utf-8'));
    } catch (e) {
        console.error("Error loading games:", e);
        return [];
    }
}

function saveGames(games) {
    try {
        fs.writeFileSync(GAMES_FILE, JSON.stringify(games, null, 4));
    } catch (e) {
        console.error("Error saving games:", e);
    }
}

function hashPassword(password) {
    return crypto.createHash('sha256').update(password).digest('hex');
}

// For socket.io events there is no HTTP req object; capture the handshake
// headers so the Catalyst SDK can still initialize for those events.
io.use((socket, next) => {
    socket.zcHeaders = socket.request && socket.request.headers ? socket.request.headers : {};
    next();
});

function getZcqlAppFromSocket(socket) {
    if (!catalystSDK) return null;
    try {
        return catalystSDK.initialize({ headers: socket.zcHeaders }, { scope: 'admin' });
    } catch (e) {
        console.error('Catalyst initialize (socket) failed:', e.message || e);
        return null;
    }
}

// Auth endpoints
app.post('/api/register', async (req, res) => {
    const { username, password } = req.body;
    if (!username || !password) return res.status(400).json({ error: 'Username and password required' });

    if (isCatalyst && catalystSDK) {
        // Data Store path (permanent)
        try {
            const existing = await dsGetUser(req, username);
            if (existing) {
                return res.status(400).json({ error: 'Username already exists' });
            }
            await dsCreateUser(req, username, hashPassword(password), 1000);
            return res.json({ message: 'Registration successful', username, elo: 1000 });
        } catch (e) {
            console.error('Register error (DataStore):', e);
            return res.status(500).json({ error: 'Database error while registering' });
        }
    }

    // Local file path
    const users = loadUsers();
    if (users[username]) {
        return res.status(400).json({ error: 'Username already exists' });
    }

    users[username] = {
        passwordHash: hashPassword(password),
        elo: 1000 // default persistent ELO
    };
    saveUsers(users);

    res.json({ message: 'Registration successful', username, elo: 1000 });
});

app.post('/api/login', async (req, res) => {
    const { username, password } = req.body;
    if (!username || !password) return res.status(400).json({ error: 'Username and password required' });

    if (isCatalyst && catalystSDK) {
        // Data Store path (permanent)
        try {
            const user = await dsGetUser(req, username);
            if (!user || user.passwordHash !== hashPassword(password)) {
                return res.status(401).json({ error: 'Invalid credentials' });
            }
            return res.json({ message: 'Login successful', username: user.username, elo: user.elo });
        } catch (e) {
            console.error('Login error (DataStore):', e);
            return res.status(500).json({ error: 'Database error while logging in' });
        }
    }

    // Local file path
    const users = loadUsers();
    const user = users[username];

    if (!user || user.passwordHash !== hashPassword(password)) {
        return res.status(401).json({ error: 'Invalid credentials' });
    }

    res.json({ message: 'Login successful', username, elo: user.elo });
});

app.post('/api/social-login', async (req, res) => {
    const { provider, email } = req.body;
    if (!provider || !email) return res.status(400).json({ error: 'Provider and email required' });

    // Mock username generation from email (e.g. test@gmail.com -> test_Google)
    const baseName = email.split('@')[0];
    const username = `${baseName}_${provider}`;

    if (isCatalyst && catalystSDK) {
        // Data Store path (permanent) - auto-register if doesn't exist
        try {
            let user = await dsGetUser(req, username);
            if (!user) {
                await dsCreateUser(req, username, hashPassword(crypto.randomBytes(16).toString('hex')), 1000);
                return res.json({ message: 'Social login successful', username, elo: 1000 });
            }
            return res.json({ message: 'Social login successful', username: user.username, elo: user.elo });
        } catch (e) {
            console.error('Social login error (DataStore):', e);
            return res.status(500).json({ error: 'Database error during social login' });
        }
    }

    // Local file path
    const users = loadUsers();

    // Auto-register if doesn't exist
    if (!users[username]) {
        users[username] = {
            passwordHash: hashPassword(crypto.randomBytes(16).toString('hex')), // random dummy password
            elo: 1000
        };
        saveUsers(users);
    }

    res.json({ message: 'Social login successful', username, elo: users[username].elo });
});

app.get('/api/my-games', async (req, res) => {
    const { username } = req.query;
    if (!username) return res.status(400).json({ error: 'Username required' });

    if (isCatalyst && catalystSDK) {
        // Data Store path (permanent)
        try {
            const games = await dsGetGames(req, username);
            return res.json(games);
        } catch (e) {
            console.error('My-games error (DataStore):', e);
            return res.status(500).json({ error: 'Database error loading games' });
        }
    }

    // Local file path
    const games = loadGames();
    const myGames = games.filter(g => g.white === username || g.black === username);
    res.json(myGames);
});

// Admin-only endpoint to view registered accounts:
//   GET /api/admin/users?key=<ADMIN_KEY>
// Configure ADMIN_KEY as an environment variable on the AppSail to activate.
app.get('/api/admin/users', async (req, res) => {
    const key = process.env.ADMIN_KEY;
    if (!key || req.query.key !== key) {
        return res.status(403).json({ error: 'Forbidden' });
    }

    if (isCatalyst && catalystSDK) {
        try {
            const rows = await dsListUsers(req);
            return res.json(rows.map(u => ({ username: u.username, elo: u.elo })));
        } catch (e) {
            console.error('Admin users error (DataStore):', e);
            return res.status(500).json({ error: 'Database error listing users' });
        }
    }

    // Local file path
    const users = loadUsers();
    res.json(Object.entries(users).map(([u, v]) => ({ username: u, elo: v.elo })));
});

// In-memory Database
const players = {}; // socket.id -> { username, elo, socket, roomId, color, isAuth }
// Queue separated by time control (minutes)
const matchmakingQueues = {
    1: [], // Bullet
    5: [], // Blitz
    15: [], // Rapid
    90: [], // Classical
};
const activeRooms = {}; // roomId -> { white: socket.id, black: socket.id, state: {} }

// Basic ELO calculation
function calculateElo(ratingA, ratingB, scoreA) {
    const K = 32;
    const expectedA = 1 / (1 + Math.pow(10, (ratingB - ratingA) / 400));
    return Math.round(ratingA + K * (scoreA - expectedA));
}

io.on('connection', (socket) => {
    console.log('New connection:', socket.id);

    // Default player registration
    players[socket.id] = {
        username: 'Guest_' + socket.id.substring(0, 4),
        elo: 100,
        socket: socket,
        roomId: null,
        color: null
    };

    socket.on('set_username', (username) => {
        if (players[socket.id] && !players[socket.id].isAuth) {
            players[socket.id].username = username || players[socket.id].username;
        }
    });

    socket.on('authenticate', ({ username, token }) => {
        // In a real app we would verify a token. For this MVP, if the client emits authenticate
        // with a username, we assume they successfully hit the login API.
        if (isCatalyst && catalystSDK) {
            // Verify via Data Store (permanent)
            dsGetUser({ headers: socket.zcHeaders }, username)
                .then(user => {
                    if (user) {
                        players[socket.id].username = user.username;
                        players[socket.id].elo = user.elo;
                        players[socket.id].isAuth = true;
                        console.log(socket.id, 'authenticated as', user.username);
                    }
                })
                .catch(e => console.error('authenticate (DataStore) failed:', e));
            return;
        }

        const users = loadUsers();
        if (users[username]) {
            players[socket.id].username = username;
            players[socket.id].elo = users[username].elo;
            players[socket.id].isAuth = true;
            console.log(socket.id, 'authenticated as', username);
        }
    });

    socket.on('join_queue', (timeControl) => {
        console.log(socket.id, 'joined queue for', timeControl, 'min');
        if (!matchmakingQueues[timeControl]) return; // Invalid time control

        // Ensure player isn't in any queue already
        for (const tc in matchmakingQueues) {
            matchmakingQueues[tc] = matchmakingQueues[tc].filter(id => id !== socket.id);
        }

        matchmakingQueues[timeControl].push(socket.id);
        tryMatchmaking(timeControl);
    });

    socket.on('leave_queue', () => {
        console.log(socket.id, 'left queue');
        for (const tc in matchmakingQueues) {
            matchmakingQueues[tc] = matchmakingQueues[tc].filter(id => id !== socket.id);
        }
    });

    socket.on('make_move', (moveData) => {
        const p = players[socket.id];
        if (p && p.roomId && activeRooms[p.roomId]) {
            let room = activeRooms[p.roomId];

            if (!room.moves) room.moves = [];
            room.moves.push(moveData);

            let now = Date.now();
            let elapsed = Math.round((now - room.lastMoveTime) / 1000);

            room.timeRemaining[room.turn] -= elapsed;
            if (room.timeRemaining[room.turn] < 0) room.timeRemaining[room.turn] = 0;

            room.turn = room.turn === 'w' ? 'b' : 'w';
            room.lastMoveTime = now;

            // Broadcast to the other person in the room
            socket.to(p.roomId).emit('opponent_move', moveData);

            // Broadcast authoritative time sync
            io.to(p.roomId).emit('time_sync', room.timeRemaining);
        }
    });

    socket.on('resign', () => {
        const p = players[socket.id];
        if (p && p.roomId && activeRooms[p.roomId]) {
            socket.to(p.roomId).emit('opponent_resigned');
        }
    });

    socket.on('offer_draw', () => {
        const p = players[socket.id];
        if (p && p.roomId && activeRooms[p.roomId]) {
            socket.to(p.roomId).emit('draw_offered');
        }
    });

    socket.on('accept_draw', () => {
        const p = players[socket.id];
        if (p && p.roomId && activeRooms[p.roomId]) {
            socket.to(p.roomId).emit('draw_accepted');
        }
    });

    socket.on('decline_draw', () => {
        const p = players[socket.id];
        if (p && p.roomId && activeRooms[p.roomId]) {
            socket.to(p.roomId).emit('draw_declined');
        }
    });

    socket.on('game_over', (result) => {
        const p = players[socket.id];
        if (!p || !p.roomId) return;

        const room = activeRooms[p.roomId];
        if (!room) return;

        // Result: { winner: 'w' | 'b' | 'draw' }
        if (room.white && room.black) {
            let pWhite = players[room.white];
            let pBlack = players[room.black];

            if (pWhite && pBlack) {
                let scoreW = 0.5, scoreB = 0.5;
                if (result.winner === 'w') { scoreW = 1; scoreB = 0; }
                else if (result.winner === 'b') { scoreW = 0; scoreB = 1; }
                else if (result.winner === 'abandon') {
                    if (p.color === 'w') { scoreW = 0; scoreB = 1; }
                    else { scoreW = 1; scoreB = 0; }
                }

                let newEloW = calculateElo(pWhite.elo, pBlack.elo, scoreW);
                let newEloB = calculateElo(pBlack.elo, pWhite.elo, scoreB);

                pWhite.elo = newEloW;
                pBlack.elo = newEloB;

                io.to(pWhite.socket.id).emit('elo_update', { newElo: newEloW });
                io.to(pBlack.socket.id).emit('elo_update', { newElo: newEloB });

                // Persist ELO + Game
                if (isCatalyst && catalystSDK) {
                    // Data Store path (permanent)
                    const dsReq = { headers: socket.zcHeaders };
                    Promise.all([
                        pWhite.isAuth ? dsUpdateUserElo(dsReq, pWhite.username, newEloW) : Promise.resolve(false),
                        pBlack.isAuth ? dsUpdateUserElo(dsReq, pBlack.username, newEloB) : Promise.resolve(false)
                    ]).catch(e => console.error('ELO persistence (DataStore) failed:', e));

                    dsSaveGame(dsReq, {
                        id: p.roomId,
                        date: new Date().toISOString(),
                        white: pWhite.username,
                        black: pBlack.username,
                        whiteElo: newEloW,
                        blackElo: newEloB,
                        winner: result.winner, // 'w', 'b', 'draw', or 'abandon'
                        moves: room.moves || []
                    }).catch(e => console.error('Game persistence (DataStore) failed:', e));
                } else {
                    // Local file path
                    const users = loadUsers();
                    let dirty = false;
                    if (pWhite.isAuth && users[pWhite.username]) {
                        users[pWhite.username].elo = newEloW;
                        dirty = true;
                    }
                    if (pBlack.isAuth && users[pBlack.username]) {
                        users[pBlack.username].elo = newEloB;
                        dirty = true;
                    }
                    if (dirty) saveUsers(users);

                    const games = loadGames();
                    games.push({
                        id: p.roomId,
                        date: new Date().toISOString(),
                        white: pWhite.username,
                        black: pBlack.username,
                        whiteElo: newEloW, // updated Elo
                        blackElo: newEloB,
                        winner: result.winner, // 'w', 'b', 'draw', or 'abandon'
                        moves: room.moves || []
                    });
                    saveGames(games);
                }
            }
        }

        // Cleanup room
        if (room.white && players[room.white]) players[room.white].roomId = null;
        if (room.black && players[room.black]) players[room.black].roomId = null;
        delete activeRooms[p.roomId];
    });

    socket.on('disconnect', () => {
        console.log('Disconnected:', socket.id);

        // Remove from queues
        for (const tc in matchmakingQueues) {
            matchmakingQueues[tc] = matchmakingQueues[tc].filter(id => id !== socket.id);
        }

        // Handle active games
        const p = players[socket.id];
        if (p && p.roomId && activeRooms[p.roomId]) {
            socket.to(p.roomId).emit('opponent_disconnected');
            // Clean up the room
            const room = activeRooms[p.roomId];
            let opponentId = p.color === 'w' ? room.black : room.white;
            if (opponentId && players[opponentId]) players[opponentId].roomId = null;
            delete activeRooms[p.roomId];
        }

        delete players[socket.id];
    });
});

function tryMatchmaking(timeControl) {
    let queue = matchmakingQueues[timeControl];
    if (!queue) return;

    while (queue.length >= 2) {
        const player1Id = queue.shift();
        const player2Id = queue.shift();

        const p1 = players[player1Id];
        const p2 = players[player2Id];

        if (p1 && p2) {
            const roomId = `room_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`;
            activeRooms[roomId] = {
                white: player1Id,
                black: player2Id,
                state: {},
                timeRemaining: { w: timeControl * 60, b: timeControl * 60 },
                lastMoveTime: Date.now(),
                turn: 'w'
            };

            p1.roomId = roomId;
            p1.color = 'w';
            p1.socket.join(roomId);

            p2.roomId = roomId;
            p2.color = 'b';
            p2.socket.join(roomId);

            // Send back the agreed-upon time control as well
            p1.socket.emit('match_found', { color: 'w', opponentName: p2.username, opponentElo: p2.elo, timeControl });
            p2.socket.emit('match_found', { color: 'b', opponentName: p1.username, opponentElo: p1.elo, timeControl });

            console.log(`Matched ${p1.username} (White) vs ${p2.username} (Black) in ${roomId} [${timeControl} min]`);
        }
    }
}

const PORT = process.env.X_ZOHO_CATALYST_LISTEN_PORT || process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`Server listening on port ${PORT} (storage: ${isCatalyst ? 'Catalyst Data Store' : 'JSON files'})`);
});
