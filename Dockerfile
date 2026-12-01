FROM node:24-bookworm-slim AS pwa
WORKDIR /src/FrontEnd
COPY FrontEnd/package.json FrontEnd/package-lock.json ./
RUN npm ci
COPY FrontEnd/ ./
COPY scripts/ci/verify-pwa-build.mjs /src/scripts/ci/
RUN npm run build && node /src/scripts/ci/verify-pwa-build.mjs --dist dist

FROM mcr.microsoft.com/dotnet/sdk:10.0 AS publish
WORKDIR /src
ENV DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1
COPY global.json ./
COPY BackEnd/FarmBovi.Api.csproj BackEnd/packages.lock.json BackEnd/
COPY tools/GanaBivi.Demo/GanaBivi.Demo.csproj tools/GanaBivi.Demo/packages.lock.json tools/GanaBivi.Demo/
RUN dotnet restore tools/GanaBivi.Demo/GanaBivi.Demo.csproj --locked-mode
COPY BackEnd/ BackEnd/
COPY tools/GanaBivi.Demo/ tools/GanaBivi.Demo/
COPY demo/datasets/v1/ /out/datasets/v1/
RUN dotnet publish BackEnd/FarmBovi.Api.csproj -c Release --no-restore -warnaserror -o /out/api \
    && dotnet publish tools/GanaBivi.Demo/GanaBivi.Demo.csproj -c Release --no-restore -warnaserror -o /out/admin \
    && test ! -e /out/api/appsettings.Development.json \
    && dotnet /out/admin/GanaBivi.Demo.dll verify-published-dataset --dataset /out/datasets/v1

FROM mcr.microsoft.com/dotnet/aspnet:10.0
USER root
RUN apt-get update \
    && apt-get install -y --no-install-recommends util-linux \
    && rm -rf /var/lib/apt/lists/* \
    && test "$(id -u app):$(id -g app)" = "1654:1654"
WORKDIR /opt/ganabivi/api
ENV ASPNETCORE_ENVIRONMENT=Production
COPY --from=publish /out/api/ ./
COPY --from=pwa /src/FrontEnd/dist/ ./wwwroot/
COPY --from=publish /out/admin/ /opt/ganabivi/admin/
COPY --from=publish /out/datasets/ /opt/ganabivi/datasets/
COPY deploy/railway-start.sh /opt/ganabivi/railway-start
ENTRYPOINT ["/opt/ganabivi/railway-start"]
