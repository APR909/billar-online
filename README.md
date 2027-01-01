# Infernal 8 Ball

Juego de billar en español para navegador. El cliente usa módulos ES, Canvas y Firebase Realtime Database. No requiere compilación.

## Ejecutar en local

Desde la raíz, ejecuta `python -m http.server 8000 --bind 127.0.0.1` y abre `http://127.0.0.1:8000`. No abras `index.html` mediante `file://`.

El cliente usa el proyecto indicado en `js/firebase-config.js`, incluso al servirlo en local. Para probar la interfaz sin tocar producción, usa un proyecto Firebase de pruebas o bloquea los módulos de Firebase en el navegador. Las partidas locales funcionan sin Firebase.

## Cómo jugar

- **Ratón:** mueve el ratón para apuntar hacia el cursor. Mantén pulsado el botón izquierdo sobre la mesa para cargar potencia y suéltalo para tirar. El medidor sube y baja entre 0 y 100 %, y la dirección queda fija durante la carga. Clic derecho o Esc cancela la carga. La guía muestra el primer contacto, la dirección de la bola golpeada o el rebote.
- **Pantalla táctil:** toca el objetivo o desliza para apuntar. Ajusta la potencia y pulsa **Tirar**. Levantar el dedo de la mesa no dispara.
- **Contrarreloj:** vacía la mesa en cualquier orden. El mejor tiempo se guarda en este navegador aunque no envíes el resultado al ranking.
- **Dos jugadores, CPU y online:** bola 8 con las reglas simplificadas descritas en **Reglas y controles**. Tras una falta, el rival toca un espacio libre para colocar la blanca. La CPU busca tiros directos y, si no encuentra uno, intenta alcanzar una bola legal.
- **Pausa y deshacer** solo en local. Deshacer restaura la mesa y el turno anteriores al último tiro humano y no rebobina el cronómetro. Contra la CPU también revierte su respuesta. No se puede deshacer un resultado final.
- **Online:** dos plazas por sala. Usa dos perfiles de navegador distintos para probar dos identidades. Recargar la misma pestaña recupera el asiento, la última mesa confirmada y, si procede, el tiro en curso. Tras 60 segundos sin conexión el rival puede ganar por abandono. Salir explícitamente cierra la sala. La revancha requiere ambos votos y alterna el saque.

## Pruebas

Con Node.js 22.12 o posterior:

```sh
node --test tests/game.test.mjs tests/input.test.mjs
```

Las pruebas de Firebase usan un emulador y un proyecto `demo-`, no las credenciales del cliente. Con Node.js 22, Java y Firebase CLI instalados:

```sh
npm --prefix firebase ci
npm --prefix firebase run rules
firebase emulators:exec --project demo-billar-network --only database "npm --prefix firebase test"
```

## Publicación

Consulta [FIREBASE.md](FIREBASE.md) para el contrato de red, las pruebas y los requisitos del despliegue.

El nuevo formato de sala no es compatible con partidas de la versión anterior. Publica el cliente y las reglas de manera coordinada, cuando no haya partidas activas. Revisa primero la configuración de autenticación anónima, Google opcional y los dominios autorizados. Las reglas de este repositorio son para una base dedicada a este juego; al desplegarlas se sustituyen las reglas anteriores de la instancia seleccionada.

`firebase/build-rules.cjs` genera `database.rules.json`. Si cambias la velocidad máxima o el formato de eventos, actualiza también el generador y vuelve a ejecutar las pruebas. La función programada `cleanupBillarRooms` requiere facturación habilitada. No incluyas dependencias de Node ni credenciales de administración en la web estática.

**Límite de confianza:** las reglas validan la identidad, los turnos, las transiciones y la forma de los resultados. La física y el cronómetro se ejecutan en el navegador, por lo que no certifican que un tiempo o una partida sean auténticos.
