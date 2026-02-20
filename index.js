const express = require("express")
const cors = require("cors")
const crypto = require("crypto")
const path = require("path")

const app = express()

const PORT = process.argv[2]
const COORDINATOR_URL = process.argv[3]
const PUBLIC_URL = process.argv[4]
const PULSE_INTERVAL = 2000

if (!PORT || !COORDINATOR_URL || !PUBLIC_URL) {
    console.log("Uso: node index.js <PORT> <COORDINATOR_URL> <PUBLIC_URL>")
    process.exit(1)
}

const id = crypto.randomUUID()

let coordinatorStatus = "Desconectado"
let lastHeartbeat = null

app.use(cors())
app.use(express.json())

// Servir HTML
app.use(express.static(path.join(__dirname, "public")))

// Endpoint interno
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
            url: COORDINATOR_URL,
            status: coordinatorStatus,
            lastHeartbeat
        }
    })
})

async function register() {
    try {
        const response = await fetch(`${COORDINATOR_URL}/register`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                id,
                url: PUBLIC_URL
            })
        })

        if (!response.ok) throw new Error()

        coordinatorStatus = "Conectado"
        console.log("Registrado correctamente")
    } catch {
        coordinatorStatus = "Error"
        console.log("Error registrando en coordinator")
    }
}

async function sendPulse() {
    try {
        const response = await fetch(`${COORDINATOR_URL}/pulse`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id })
        })

        if (!response.ok) throw new Error()

        coordinatorStatus = "Conectado"
        lastHeartbeat = Date.now()
        console.log("Pulso enviado")
    } catch {
        coordinatorStatus = "Error"
        console.log("Error enviando pulso")
    }
}

app.listen(PORT, async () => {
    console.log(`Servidor ejecutándose en puerto ${PORT}`)
    console.log(`Worker ID: ${id}`)

    await register()
    setInterval(sendPulse, PULSE_INTERVAL)
})
