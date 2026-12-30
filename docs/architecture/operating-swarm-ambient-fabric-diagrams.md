# Operating Swarm — diagrams for the ambient agent fabric

**Status:** proposed architecture diagrams / Wave 1, not evidence of a running implementation.
**Primary specification:** [ambient agent fabric](operating-swarm-ambient-agent-fabric.md).
**Caution:** symbolic arrows describe desired authorized contracts, not existing deployed network connections.

## 1. Product topology

The diagram intentionally places Home Assistant **beside** the robot data/control plane, not between an agent and ROS 2.

~~~mermaid
flowchart TB
  U["Operator: Bluetooth headset / text / touchscreen"]
  C1["Samsung Android<br/>Chrome or native companion"]
  C2["Duet<br/>browser cockpit"]
  C3["Surface / Omarchy<br/>browser cockpit"]
  U --> C1 & C2 & C3
  subgraph SWARM["OPERATING SWARM — persistent server-owned room"]
    ROOM["Room broker<br/>canonical chat • participant roster<br/>floor • jobs • ownership • approvals"]
    AGENTS["Specialist agent seats<br/>Coordinator • Samsung • Duet<br/>Surface • Reachy • Waveshare"]
    BUS["Authorized capability broker<br/>leases • audit • delegation"]
    ROOM <--> AGENTS
    AGENTS <--> BUS
  end
  C1 <-->|"HTTPS + WSS / voice"| ROOM
  C2 <-->|"HTTPS + WSS / sync"| ROOM
  C3 <-->|"HTTPS + WSS / sync"| ROOM
  subgraph AI["AI COMPUTE FABRIC"]
    POLICY["Routing policy<br/>PRIVATE / HYBRID / PERFORMANCE"]
    LAN["LAN services<br/>LLM • System-1 • STT • TTS • Vision"]
    CLOUD["Approved cloud providers<br/>per-capability opt-in"]
    POLICY --> LAN
    POLICY -. "if approved" .-> CLOUD
  end
  AGENTS --> POLICY
  subgraph DEV["DEVICE MCPs"]
    ADB["Samsung — scoped ADB"]
    VNC["Duet — VNC / compatible control"]
    X11["Surface — X11 / Wayland bridge"]
  end
  BUS --> ADB
  BUS --> VNC
  BUS --> X11
  subgraph ROBOTS["DIRECT ROBOT PATH"]
    RMCP["Robot MCP adapter<br/>allowlist + bounded actions"]
    ROS["ROS 2 when available<br/>otherwise native robot SDK"]
    ACT["Motors • arm • pan/tilt<br/>cameras • telemetry"]
    REACHY["Reachy Subconscious<br/>affect / expression selection"]
    RMCP --> ROS --> ACT
    RMCP --> REACHY
  end
  BUS --> RMCP
  subgraph ENV["OPTIONAL ENVIRONMENT PLANE"]
    HA["Home Assistant<br/>presence • rooms • sensors"]
    MQTT["MQTT / HA event APIs<br/>normalized observations"]
    HA --> MQTT
  end
  MQTT -. "context, not a motor gateway" .-> ROOM
~~~

## 2. Communication channels / authority

~~~mermaid
flowchart LR
  AUDIO["Audio / video stream"] ==>|"WSS or approved secure media"| BROKER["Live room/media broker"]
  BROWSER["Browser or companion"] -->|"HTTPS CRUD, snapshots"| API["Swarm API"]
  BROKER -->|"typed room event"| EVENTS["Room event journal"]
  API --> EVENTS
  EVENTS -->|"replay then live"| UI["All screens"]
  MQTT["HA / MQTT environment observations"] -.->|"TTL + schema validation"| EVENTS
  AGENT["Authorized agent"] -->|"MCP invocation"| AUTH["Policy + lease + approval"]
  AUTH -->|"allowed"| DRIVER["ADB / VNC / ROS 2 / Subconscious"]
  DRIVER -->|"ack/status"| EVENTS
  STOP["Physical STOP"] -->|"independent bounded stop path"| DRIVER
~~~

**Legend:** solid edges are intended request/command contracts, dashed edges are observation/context or conditional links, thick edges carry time-sensitive media. Every physical action crosses policy and control-lease checking; environmental MQTT cannot directly bypass this boundary.

## 3. Voice conversation and idle-time handoff

~~~mermaid
sequenceDiagram
  autonumber
  participant User
  participant Client as Browser / companion
  participant Room as Voice room broker
  participant A as Agent A (Surface)
  participant B as Agent B (Samsung)
  participant Job as Durable jobs
  User->>Client: "Surface, start the task"
  Client->>Room: authenticated utterance / room_id
  Room->>A: addressed request
  A->>Job: queue long-running task
  Job-->>Room: task receipt; A WORKING
  Room-->>Client: A task queued; floor free
  User->>Client: "Samsung, check my phone"
  Client->>Room: utterance during A's work
  Room->>B: addressed request
  B-->>Room: result ready
  Room-->>Client: B gets floor + voice identity
  Job-->>Room: A RESULT_READY
  Note over Room: Do not interrupt user/B; retain queued result
  User->>Client: "Any update, Surface?"
  Client->>Room: user request
  Room-->>Client: Grant A floor and deliver queued result
~~~

## 4. Responsibility handoff and orphan recovery

~~~mermaid
stateDiagram-v2
  [*] --> Owned: task allocated
  Owned --> Working: executor starts
  Working --> Owned: incremental result
  Owned --> HandingOff: requested agent removal
  HandingOff --> Owned: successor accepted / owner atomically reassigned
  HandingOff --> Owned: handoff refused / original owner retained
  Owned --> Orphaned: unexpected owner loss
  Working --> Orphaned: crash or disconnect
  Orphaned --> Paused: unsafe continuation prohibited
  Paused --> Owned: eligible successor approved
  Owned --> Done: verified completion
  Done --> [*]
~~~

An approval is not magically inherited by an agent that joins a room; already-authorized work references the approval's original scope and must be rechecked.

## 5. Reachy / Waveshare robot and HA separation

~~~mermaid
sequenceDiagram
  autonumber
  participant Sensor as Presence sensor
  participant HA as Home Assistant
  participant Room as Operating Swarm
  participant Agent as Reachy specialist agent
  participant Sub as Reachy Subconscious
  participant MCP as Robot MCP/ROS 2 or native SDK
  participant Camera as Robot camera
  participant Vision as Selected vision worker
  Sensor-->>HA: room occupancy changed
  HA-->>Room: authenticated normalized presence event
  Room->>Agent: context/event policy dispatch
  Agent->>Sub: set high-level affect / attention (if supported)
  Sub-->>Agent: ack; local animation selection
  Agent->>MCP: bounded orient/actuate (only if authorized)
  MCP-->>Agent: ack / safety state
  Agent->>MCP: camera.capture (authorized)
  MCP->>Camera: acquire approved still
  Camera-->>MCP: image
  MCP->>Vision: policy-eligible inference route
  Vision-->>Agent: observation
  Note over HA,MCP: HA is NOT the video or actuator gateway
~~~

Exact API commands and topics are illustrative until hardware/Subconscious inventory. Motor reflex/safety loops remain local even when the network disappears.

## 6. Phases, dependencies and visible product

~~~mermaid
flowchart LR
  SPEC["W1: product spec<br/>+ issues"] --> HA["W2: HA read events"]
  SPEC --> CORE["W3: room + jobs + voice"]
  SPEC --> ROUTE["W4: compute workers"]
  CORE --> DEV["Device agents + leases"]
  ROUTE --> DEV
  HA --> PRES["Embodied presence"]
  DEV --> PRES
  ROUTE --> PRES
  CORE --> APP["Android companion"]
  DEV --> UI["Multi-screen cockpit"]
  CORE --> UI
  ROUTE --> UI
  PRES --> UI
~~~

This is a dependency graph, **not** a commitment to finish one full phase before starting every independent investigation. Wave 1 is docs/ticket capture only. Approval gates govern subsequent code, network, inference, physical actuation and deployment.
