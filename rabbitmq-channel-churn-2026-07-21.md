# RabbitMQ Channel-Churn — 21. Juli 2026

**Instanz:** [myrtle-magenta-gull.rmq6.cloudamqp.com](https://myrtle-magenta-gull.rmq6.cloudamqp.com/)  
**Zeitpunkt:** 21.07.2026, ~16:00 CEST

---

## Kurzfassung

Es flackern **keine Connections**, sondern **Channels**:

| Metrik | Rate |
|---|---|
| `connection_created` / `connection_closed` | ~0/s |
| `channel_created` | **~350/s** |
| `channel_closed` | **~350/s** |

Connections sind stabil (~3.450). Clients öffnen und schließen Channels pro Operation auf denselben Connections.

---

## Hauptverursacher

| Dimension | Befund |
|---|---|
| Peer | **`81.89.197.227`** (Hector) |
| Client | **RabbitMQ / .NET** |
| Services | vor allem `CheckinOutService`, daneben `MembershipService`, `AccountingService`, `CustomerService`, `EventCollector` |
| Scope | viele Tenant-Vhosts (User ≈ Vhost) |

Pattern: Connections mit **wenigen, kurzlebigen Channels** (oft 2–11), nicht Connections mit vielen langlebigen Channels.

---

## Activity-Proxy: Reductions/s

Die Management-API liefert **keine Channel-Churn-Rate pro Connection**. Als Proxy dient `reductions_details.rate` (Erlang-Arbeit pro Connection; Channel open/close und AMQP-Traffic treiben das).

### Aggregiert nach Service

| Service | Σ reductions/s |
|---|---|
| CheckinOutService | **9.185** |
| MembershipService | 8.794 |
| AccountingService | 7.319 |
| CustomerService | 7.146 |
| EventCollector | 6.547 |
| EmployeesService | 5.773 |
| ArticlesService | 5.614 |
| AppsiteBackend | 4.487 |
| DsbConnectService | 3.923 |
| CourseManagementService | 3.545 |

### Aggregiert nach Peer / Client

| Peer | Σ reductions/s |
|---|---|
| **81.89.197.227** | **54.242** |
| übrige Peers | deutlich weniger |

| Client | Σ reductions/s |
|---|---|
| **RabbitMQ / .NET** | **~72.000** |
| amqplib / Node | ~2.000 |

### Top-Connections (Einzelwerte)

| red/s | Channels | User @ Vhost | Service | Peer |
|---|---|---|---|---|
| 892 | 9 | s5fr | CheckinOutService | 87.245.57.95 |
| 578 | 5 | mgpbch | AccountingService | 87.138.247.88 |
| ~540–556 | 11 | diverse Tenants | CheckinOutService | 81.89.197.227 |

---

## Interpretation

- **Viele Channels ≠ hoher Churn.** Der globale ~350/s-Churn kommt von Connections mit wenigen, kurzlebigen Channels.
- Typisches .NET-Anti-Pattern: Channel (`IModel` / `CreateModel`) pro Publish/RPC öffnen und wieder schließen.
- Das belastet Stats-DB und Management-Plugin zusätzlich zu den ohnehin vielen Queues/Vhosts.

---

## Empfohlene Richtung

1. In den Hector-.NET-Services (v. a. `CheckinOutService`) **Channel-Pooling** / langlebige Channels nutzen.
2. Für exakte Attribution ggf. kurzzeitig Broker-Logs zu `channel.created` / `channel.closed` — die Management-API reicht dafür nicht.

---

## Datenquelle

RabbitMQ Management API: `/api/overview` (globale Churn-Raten), `/api/connections` (`reductions_details.rate`, `client_properties.connection_name`). Snapshot-Vergleiche der Channel-Liste unterschätzen den Churn stark, weil Channels kürzer leben als ein Full-Fetch.
