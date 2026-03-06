const express = require("express")
const cors = require("cors")
const crypto = require("crypto")
const path = require("path")

const app = express()

const PORT = process.argv[2]
const PUBLIC_URL = process.argv[4]
const PULSE_INTERVAL = 2000

if (!PORT || !process.argv[3] || !PUBLIC_URL) {
    console.log("Uso: node index.js <PORT> <COORDINATORS_COMMA_SEPARATED> <PUBLIC_URL>")
    process.exit(1)
}

let coordinators = process.argv[3].split(",")
const PRIMARY_URL = coordinators[0]   // primario original, para el failback
let currentCoordinatorIndex = 0

const id = crypto.randomUUID()

let workerState = "Sin coordinador"
let lastHeartbeat = null

app.use(cors())
app.use(express.json())
app.use(express.static(path.join(__dirname, "public")))

function getCurrentCoordinator() {
    if (coordinators.length === 0) return null
    return coordinators[currentCoordinatorIndex]
}

// sincroniza backups conocidos desde el coordinador actual
async function syncBackupList() {
    const coordinator = getCurrentCoordinator()
    if (!coordinator) return
    try {
        const resp = await fetch(`${coordinator}/backups`)
        const backupList = await resp.json()
        if (Array.isArray(backupList)) {
            for (const url of backupList) {
                if (url && !coordinators.includes(url)) {
                    coordinators.push(url)
                    console.log("Backup descubierto:", url)
                }
            }
        }
    } catch (e) {
        console.log("No se pudo obtener lista de backups:", e.message)
    }
}

async function tryRegister() {
    const coordinator = getCurrentCoordinator()
    if (!coordinator) return false

    try {
        const response = await fetch(`${coordinator}/register`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id, url: PUBLIC_URL })
        })
        if (!response.ok) return false
        const data = await response.json()
        // agregar backups que devuelve el coordinador
        if (data.backups && Array.isArray(data.backups)) {
            for (const url of data.backups) {
                if (url && !coordinators.includes(url)) {
                    coordinators.push(url)
                    console.log("Backup descubierto en registro:", url)
                }
            }
        }
        return true
    } catch {
        return false
    }
}

async function failover() {
    if (coordinators.length === 0) {
        workerState = "Sin coordinador"
        return
    }

    const initialIndex = currentCoordinatorIndex
    let triedAll = false

    while (!triedAll) {
        currentCoordinatorIndex = (currentCoordinatorIndex + 1) % coordinators.length

        console.log("Intentando nuevo coordinador:", getCurrentCoordinator())

        const success = await tryRegister()

        if (success) {
            workerState = "Conectado"
            console.log("Failover exitoso →", getCurrentCoordinator())
            await syncBackupList() // sincronizar lista completa desde el nuevo coordinador
            return
        }

        if (currentCoordinatorIndex === initialIndex) {
            triedAll = true
        }
    }

    workerState = "Sin coordinador"
    console.log("Todos los coordinadores están caídos")
}

async function register() {
    const success = await tryRegister()

    if (success) {
        workerState = "Conectado"
        console.log("Registrado correctamente en", getCurrentCoordinator())
        await syncBackupList()
    } else {
        console.log("Error registrando. Iniciando failover...")
        workerState = "Failover"
        await failover()
    }
}

async function sendPulse() {
    const coordinator = getCurrentCoordinator()
    if (!coordinator) return

    try {
        const response = await fetch(`${coordinator}/pulse`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id })
        })

        if (!response.ok) throw new Error()

        const data = await response.json()
        // actualizar backups en cada pulso
        if (data.backups && Array.isArray(data.backups)) {
            for (const url of data.backups) {
                if (url && !coordinators.includes(url)) {
                    coordinators.push(url)
                    console.log("Nuevo backup descubierto via pulso:", url)
                }
            }
        }

        workerState = "Conectado"
        lastHeartbeat = Date.now()
        console.log("Pulso enviado a", coordinator)

    } catch {
        console.log("Error enviando pulso. Iniciando failover...")
        workerState = "Failover"
        await failover()
    }
}

// si estamos en un backup, intenta volver al primario original periodicamente
async function intentarReconectarAlPrimario() {
    if (getCurrentCoordinator() === PRIMARY_URL) return // ya estamos en el primario
    console.log("Verificando si el primario volvio:", PRIMARY_URL)
    try {
        const response = await fetch(`${PRIMARY_URL}/register`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id, url: PUBLIC_URL })
        })
        if (!response.ok) return
        const data = await response.json()
        // primario respondio, volver a el
        currentCoordinatorIndex = coordinators.indexOf(PRIMARY_URL)
        if (currentCoordinatorIndex === -1) {
            coordinators.unshift(PRIMARY_URL)
            currentCoordinatorIndex = 0
        }
        workerState = "Conectado"
        lastHeartbeat = Date.now()
        console.log("Primario recuperado, reconectado a:", PRIMARY_URL)
        if (data.backups && Array.isArray(data.backups)) {
            for (const url of data.backups) {
                if (url && !coordinators.includes(url)) coordinators.push(url)
            }
        }
        await syncBackupList()
    } catch (e) {
        console.log("Primario todavia no disponible:", e.message)
    }
}

// ── Endpoints ──────────────────────────────────────────────

app.get("/status", (req, res) => {
    res.json({
        worker: {
            id,
            port: PORT,
            publicUrl: PUBLIC_URL,
            heartbeatInterval: PULSE_INTERVAL,
            timestamp: Date.now()
        },
        coordinator: {
            current: getCurrentCoordinator(),
            list: coordinators,
            state: workerState,
            lastHeartbeat
        }
    })
})

// Cambiar coordinador activo + re-registrarse
app.post("/change-coordinator", async (req, res) => {
    const { newCoordinatorUrl } = req.body

    if (!newCoordinatorUrl) {
        return res.status(400).json({ error: "URL requerida" })
    }

    if (!coordinators.includes(newCoordinatorUrl)) {
        coordinators.push(newCoordinatorUrl)
    }

    currentCoordinatorIndex = coordinators.indexOf(newCoordinatorUrl)

    await register()

    res.json({
        message: "Coordinador cambiado",
        current: getCurrentCoordinator()
    })
})

// Agregar backup sin cambiar coordinador activo
app.post("/add-backup", async (req, res) => {
    const { backupUrl } = req.body

    if (!backupUrl) {
        return res.status(400).json({ error: "URL requerida" })
    }

    if (!coordinators.includes(backupUrl)) {
        coordinators.push(backupUrl)
        console.log("Backup agregado:", backupUrl)
    }

    res.json({
        message: "Backup agregado",
        list: coordinators
    })
})

// ── Arranque ───────────────────────────────────────────────

app.listen(PORT, async () => {
    console.log(`Worker ejecutándose en puerto ${PORT}`)
    console.log(`Worker ID: ${id}`)
    console.log("Coordinadores conocidos:", coordinators)

    await register()
    setInterval(sendPulse, PULSE_INTERVAL)
    // sincronizar lista de backups cada 10 segundos
    setInterval(syncBackupList, 10000)
    // intentar volver al primario cada 10 segundos si estamos en un backup
    setInterval(intentarReconectarAlPrimario, 10000)
})