"""Render the production-only dynamic configuration for Mini PC Traefik."""

import argparse
from ipaddress import IPv4Address
from pathlib import Path

import yaml

from runtime import DOMAIN

PREFIX = "fb-prod-"


def render(template: str, address: str, port: int) -> dict:
    ip = IPv4Address(address)
    if (not ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_unspecified or ip.is_reserved
            or not 1 <= port <= 65535):
        raise ValueError("Expected the Framework LAN endpoint")
    source = yaml.safe_load(template.replace("{{DOMAIN}}", DOMAIN))["http"]
    routes = {group: {PREFIX + k: v for k, v in items.items()} for group, items in source.items()}
    for router in routes["routers"].values():
        router["service"] = PREFIX + router["service"]
        router["middlewares"] = [PREFIX + name for name in router["middlewares"]]
    for service in routes["services"].values():
        backend = service["loadBalancer"]
        backend["serversTransport"] = PREFIX + backend["serversTransport"]
        backend["servers"] = [{"url": f"https://{ip}:{port}"}]
    for transport in routes["serversTransports"].values():
        transport.update(serverName="familybudget.internal", rootCAs=["/conf.d/fb-ca.pem"],
                         certificates=[{"certFile": "/conf.d/fb-client.pem", "keyFile": "/conf.d/fb-client.key"}])
    return {"http": routes}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("template", type=Path)
    parser.add_argument("address")
    parser.add_argument("port", type=int)
    args = parser.parse_args()
    print(yaml.safe_dump(render(args.template.read_text(), args.address, args.port), sort_keys=False))
