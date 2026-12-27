# Cuentas opcionales de Antinex

El Worker sirve cuentas y segundas opiniones por rutas separadas. El uso local como invitado no genera un perfil. La cuenta tampoco concede acceso a Agnes. Se conservan los límites por instalación y el presupuesto global.

## Configuración

- El binding D1 `ACCOUNTS` apunta a `antinex-accounts`. En otra cuenta de Cloudflare crear una base propia y sustituir el identificador en `wrangler.jsonc`. Aplicar `npx wrangler d1 migrations apply antinex-accounts --local` y, para el despliegue autorizado, `npx wrangler d1 migrations apply antinex-accounts --remote`. Las migraciones se versionan en `migrations/`.
- Google usa un cliente OAuth de aplicación web y el retorno `https://antinex-api.juarpla.workers.dev/v1/account/callback/google`. Configurar `LOGIN_GOOGLE_ID` y `LOGIN_GOOGLE_SECRET` con `wrangler secret put`. Mantener el acceso de prueba hasta aprobar la publicación.
- Apple usa el App ID principal `com.antinex`, el Services ID `com.antinex.login` y el retorno `https://antinex-api.juarpla.workers.dev/v1/account/callback/apple`. Los identificadores de equipo y clave están en `LOGIN_APPLE_TEAM` y `LOGIN_APPLE_KEY_ID`. Configurar `LOGIN_APPLE_PRIVATE_KEY` con la clave PEM P-256 de Sign in with Apple mediante la entrada estándar de Wrangler. Conservar el respaldo fuera de los repositorios. Estas variables son independientes de App Attest.
- Un cambio de dominio requiere actualizar las dos configuraciones externas, el origen en `src/login-provider.ts` y ambos clientes nativos. No registrar cuerpos, URLs de retorno ni cabeceras de autorización. Los secretos, registros de acceso y datos de prueba reales deben quedar fuera de Git.

## Ciclo de sesión

Las rutas de aplicación son POST JSON en `/v1/account/` sobre HTTPS. Las operaciones autenticadas requieren la sesión de Antinex en la cabecera Authorization con esquema Bearer.

| Ruta | Operación |
| --- | --- |
| `start` | Acepta un único campo `provider` con `google` o `apple`. Devuelve URL y prueba efímera para el proceso nativo. |
| `callback/google` y `callback/apple` | GET de Google o POST de formulario de Apple. Comprueban el estado y el proveedor. Devuelven un ticket opaco por el esquema móvil. |
| `finish` | Requiere `ticket` y `proof`. Consume el intento atómicamente y valida el token del proveedor antes de crear una sesión. |
| `me` y `logout` | Consultan el perfil y revocan la sesión actual, respectivamente. Aceptan un objeto vacío y requieren sesión. |
| `delete-start` y `delete-finish` | Repiten el protocolo con una sesión válida. Se comprueba la misma identidad y se solicita la revocación al proveedor antes de borrar el perfil y sus sesiones. |

D1 guarda el proveedor, su identificador de usuario, el correo verificado si está disponible, el ID interno y la fecha de creación. La identidad es única por proveedor y sujeto. No se vinculan perfiles por correo. Las sesiones se guardan como hashes y duran 30 días. Los intentos duran 10 minutos y el código cifrado de retorno, 90 segundos. Los vencimientos se aplican en cada uso y el siguiente inicio limpia filas vencidas. D1 no almacena tokens de acceso o actualización del proveedor. No se guardan casos, archivos ni claves de bóveda en estas tablas.

`npm test` ejecuta pruebas locales con SQLite en memoria y claves de prueba. Incluyen las migraciones, la separación entre proveedores, las firmas y sus campos obligatorios, los intentos vencidos y repetidos, las cancelaciones, la revocación y la eliminación con reautenticación. Para validar el servicio completo se necesita completar el consentimiento con cuentas de prueba de ambos proveedores.

# Segunda opinión de Antinex · H7

La app lleva únicamente el dominio público del servicio. En un caso, el usuario puede revisar tres etiquetas y confirmar un envío. El servidor construye la consulta a [Agnes 3.0 Flash](https://www.agnes-ai.com/en/docs/agnes-30-flash) y devuelve dos códigos. El móvil los traduce localmente. La opinión es orientativa, no comprueba el original ni reemplaza el hallazgo local.

## Desarrollo sin credenciales

Desde la raíz de este repositorio, con Node 24 actualizado, ejecuta lo siguiente.

```sh
npm ci
npm run typecheck
npm test
node test/fixture.ts
```

Las pruebas abren puertos efímeros en loopback. La última orden inicia el servicio de prueba en `127.0.0.1:18707` con el transporte hacia Agnes simulado. No consume cuota. Acepta un argumento opcional con la ruta a un archivo de control que contenga `ok`, `timeout`, `invalid` o `error`. Solo el servidor de prueba escribe el contador y el estado HTTP por intento.

## Contrato

- `POST /v1/case-review` acepta hasta 256 bytes de JSON. El servidor reconstruye el objeto a partir del [catálogo cerrado](contracts/review.json) y genera su propia instrucción fija. Los 23 motivos producen 22 resúmenes distintos. Dos motivos de audio sin análisis tienen la misma representación.
- El único contenido variable del caso es la categoría, la señal y la calidad de la muestra. No se admite texto libre, remitente, enlace, audio, identificador, idioma, marca temporal ni información de la bóveda. Las cabeceras del teléfono nunca se reenvían a Agnes.
- La respuesta a la app contiene exclusivamente `assessment` y `action`, validados en ambos extremos según [las opciones permitidas](contracts/opinion.ts). Los errores solo devuelven `{}`. Un 429 indica límite de uso, un 502 indica un fallo del proveedor o respuesta inválida y un 504 indica que se agotó el tiempo.
- El servidor Node de desarrollo limita cada proceso a cuatro consultas simultáneas, 60 por minuto y seis por dirección del par TCP por minuto en ventanas fijas. Solo mantiene contadores en memoria, que borra cada minuto. Hay 8 segundos de espera para Agnes y 18 por solicitud en el dispositivo. No hay almacenamiento de casos, caché de respuestas ni reintentos programados. Cerrar el caso cancela la espera. No puede retirar datos que ya se hayan transmitido.
- El servicio que recibe la conexión ve la IP de origen. El proveedor recibe una petición desde el servidor. Las etiquetas pueden revelar el tipo de incidente. Antes de activar el servicio, confirmar las condiciones de la cuenta y la [política de privacidad de Agnes](https://www.agnes-ai.com/en/docs/privacy-policy), incluida la conservación de datos. Deshabilitar registros de acceso con IP, trazas de cuerpos, cabeceras y errores sin filtrar también en la infraestructura.

## Cloudflare Workers

El despliegue de referencia atiende `POST https://antinex-api.juarpla.workers.dev/v1/case-review`. La [app](https://github.com/Juarpla/antinex-app) se distribuye por separado. El Worker valida el mismo contrato que el servidor Node de desarrollo. El identificador del caso y la IP no forman parte del mensaje enviado a Agnes.

- Un [límite por ubicación](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) permite aproximadamente seis intentos por IP y minuto. Las redes compartidas pueden agrupar a varias personas.
- El [Durable Object con SQLite](https://developers.cloudflare.com/durable-objects/platform/pricing/) global reserva cada intento antes de llamar al proveedor. El máximo inicial es de 100 intentos por día UTC, 60 por minuto y cuatro consultas simultáneas. Una respuesta 429 de Agnes pausa las llamadas globales durante al menos un minuto y respeta Retry-After hasta un día. Se conserva el límite de intentos global. El plan de Cloudflare y el coste de Agnes son independientes.
- El acceso de operador usa un secreto independiente para pruebas manuales. Solo aplica a la ruta de diagnóstico mediante Bearer, sin cabeceras móviles. Los clientes de tienda usan el protocolo siguiente y nunca reciben ese token.

## Verificación móvil

1. Tras confirmar el envío, la app llama por HTTPS a `POST /v1/review-challenge` con Content-Type application/json, cuerpo vacío y cabeceras `X-Antinex-Platform` (android o ios) y `X-Antinex-Installation` (32 bytes en base64url sin relleno). El servidor entrega un nonce aleatorio de un solo uso durante 120 segundos e indica si necesita una atestación inicial de Apple.
2. La prueba cubre los bytes UTF-8 de `antinex-review-v1`, plataforma, identificador, nonce y el cuerpo JSON exacto, unidos con un salto de línea y sin salto final. El cliente añade `X-Antinex-Nonce` y `X-Antinex-Proof` al POST de revisión. El nonce se consume antes de verificar. Un segundo intento concurrente se rechaza. Los identificadores y las pruebas no se reenvían a Agnes.
3. Cada instalación tiene un objeto independiente identificado por un hash de plataforma e identificador. Persiste contadores, un desafío de vida corta y, en iOS, la clave pública y el contador de firmas. Se programa el borrado tras 2 días de inactividad en Android o 90 en iOS. Un desafío inicial abandonado se elimina en unos 3 minutos. El registro de cuota se renueva con el primer uso del nuevo día UTC. Los identificadores son seudónimos. Borrar datos o reinstalar puede reiniciar la cuota individual. El límite global se mantiene.
4. `FREE_REVIEWS_PER_DAY=3` y `FREE_TOKENS_PER_DAY=1600` son límites de beta. Cada llamada reserva 1024 tokens antes de salir. El catálogo limita la entrada y el proveedor tiene 128 tokens máximos de salida. Se ajusta el consumo con el mayor entre total_tokens y la suma de entrada y salida. Si falta el recuento o se desconoce el resultado, queda la reserva estimada. Un rechazo por límite global o 429 de Agnes libera la reserva individual. Agotar cualquiera de los límites diarios devuelve 429 con `X-Antinex-Limit: daily`. Este control de admisión no sustituye la facturación del proveedor. Si cambian los límites visibles, actualizar también el texto bilingüe del cliente.
5. El servidor Node y la ruta localhost de interfaz son herramientas de desarrollo sin el protocolo de tienda. No exponerlos como alternativas públicas al Worker.

### Configuración por plataforma

Configurar los secretos en el Worker antinex-api desde Cloudflare o con `npx wrangler secret put NOMBRE`. El valor se introduce por el diálogo seguro. No guardar archivos de cuenta de servicio dentro de los repositorios. Sin la configuración de una plataforma, su ruta móvil devuelve 503 antes de contactar con Agnes.

- **Android**. Vincular el proyecto de Google Cloud con la app `com.antinex` en Play Console y habilitar [Play Integrity](https://developer.android.com/google/play/integrity/setup). Guardar en `PLAY_SERVICE_ACCOUNT` el JSON de la cuenta de servicio del proyecto habilitado. Configurar `PLAY_CERT_SHA256` con los 32 bytes de la huella SHA-256 del certificado de firma de Play en base64url sin relleno. La huella de la clave de subida no sirve. Se verifican el paquete, el certificado, la antigüedad, el hash de la petición, el reconocimiento de la app, la licencia y la integridad del dispositivo. Se rechazan veredictos de prueba.
- **iOS**. Configurar `APPLE_TEAM_ID` con el identificador de diez caracteres correspondiente a `com.antinex`. La primera solicitud exige [App Attest](https://developer.apple.com/documentation/devicecheck/validating-apps-that-connect-to-your-server) de producción. Las siguientes exigen una firma sobre el desafío y el cuerpo con un contador estrictamente creciente. No se necesita la clave privada de distribución en el servidor.
- **Validación**. Las pruebas locales usan respuestas controladas para Google, firmas sintéticas para la comprobación de aserciones de Apple y un proveedor simulado. Probar además en el canal interno de Play y en un iPhone firmado con un perfil compatible. No registrar cabeceras, pruebas ni cuerpos en los sistemas de diagnóstico.

### Despliegue manual

```sh
npm ci
npm run typecheck
npm test
npm run dry-run
npx wrangler whoami
npm run deploy
```

El despliegue publica el código local. Subir un commit a GitHub no actualiza el Worker automáticamente. Para probar desde la máquina autorizada, ejecutar el siguiente comando con Node 24. Envía solo las tres etiquetas sintéticas de la muestra HTTP y consume un intento real si el servicio está activo.

```sh
node scripts/check-review.ts
```

### Secretos y rotación

- `AGNES_API_KEY` es un [secreto de Cloudflare](https://developers.cloudflare.com/workers/configuration/secrets/). Para rotarlo usar `npx wrangler secret put AGNES_API_KEY` e introducir el nuevo valor en el diálogo privado. Comprobar el servicio y revocar la clave anterior en Agnes. Para deshabilitar el proveedor, retirar el secreto con `npx wrangler secret delete AGNES_API_KEY`. Mantener cualquier copia local de `.env` protegida y fuera de Git.
- El token local de operador va en `.env.review`, con permisos 0600, bajo el nombre `ANTINEX_REVIEW_TOKEN`. Para rotarlo, generar 32 bytes aleatorios con un generador seguro y escribirlos en hexadecimal minúsculo. Configurar `REVIEW_TOKEN_SHA256` mediante `npx wrangler secret put REVIEW_TOKEN_SHA256` con el SHA-256 en hexadecimal del texto del token sin salto de línea. El Worker recibe el token como Bearer y verifica su hash. Al actualizar el hash se invalida el token anterior.
- No copiar ninguno de estos valores a la app, GitHub, capturas, telemetría ni mensajes. La aplicación móvil conserva su funcionamiento local y no utiliza la credencial de operador.

### Contratos y desarrollo

`contracts/` incluye una copia versionada de los dos archivos de `shared/contracts/` de la app. Al modificar el contrato v1 ejecutar `./scripts/check-contracts.sh` en el repositorio de la app con este clon en su carpeta local `backend/`. Mantener compatibilidad con clientes ya distribuidos. `npm run dev` ejecuta Wrangler localmente. `npm start` conserva el servidor Node de desarrollo en `127.0.0.1:8080` y requiere la variable de entorno privada `AGNES_API_KEY`. Para probar sin conexión al proveedor usar `node test/fixture.ts`.
