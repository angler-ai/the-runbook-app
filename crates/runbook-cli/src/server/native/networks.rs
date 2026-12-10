use super::*;
use std::{collections::BTreeMap, net::Ipv4Addr};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub(super) struct NetworkPlan {
    pub(super) runner: [u8; 3],
    pub(super) ingress: [u8; 3],
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) core_db: Option<[u8; 3]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) edge: Option<[u8; 3]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) runner_egress: Option<[u8; 3]>,
}

impl NetworkPlan {
    fn subnets(self) -> [(&'static str, Option<[u8; 3]>); 5] {
        [
            ("runner-internal", Some(self.runner)),
            ("ingress", Some(self.ingress)),
            ("core-db", self.core_db),
            ("edge", self.edge),
            ("runner-egress", self.runner_egress),
        ]
    }

    pub(super) fn valid(self) -> bool {
        let mut seen = std::collections::HashSet::new();
        self.subnets()
            .into_iter()
            .filter_map(|(_, subnet)| subnet)
            .all(|subnet| address(subnet, 0).is_private() && seen.insert(subnet))
    }
}

pub(super) fn address([a, b, c]: [u8; 3], host: u8) -> Ipv4Addr {
    Ipv4Addr::new(a, b, c, host)
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Cidr {
    first: u32,
    last: u32,
}

impl Cidr {
    fn parse(value: &str) -> Option<Self> {
        let (address, bits) = value.split_once('/').unwrap_or((value, "32"));
        let address = u32::from(address.parse::<Ipv4Addr>().ok()?);
        let bits = bits.parse::<u32>().ok().filter(|bits| *bits <= 32)?;
        let mask = u32::MAX.checked_shl(32 - bits).unwrap_or(0);
        Some(Self {
            first: address & mask,
            last: address | !mask,
        })
    }

    fn subnet(octets: [u8; 3]) -> Self {
        let first = u32::from(address(octets, 0));
        Self {
            first,
            last: first + 255,
        }
    }

    fn overlaps(self, other: Self) -> bool {
        self.first <= other.last && other.first <= self.last
    }

    fn contains(self, other: Self) -> bool {
        self.first <= other.first && self.last >= other.last
    }
}

#[derive(Deserialize)]
struct Route {
    dst: Option<String>,
    dev: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct DockerNetwork {
    id: String,
    name: String,
    driver: String,
    labels: Option<BTreeMap<String, String>>,
    options: Option<BTreeMap<String, String>>,
    #[serde(rename = "IPAM")]
    ipam: Ipam,
}

#[derive(Deserialize)]
struct Ipam {
    #[serde(rename = "Config")]
    config: Option<Vec<Pool>>,
}

#[derive(Deserialize)]
struct Pool {
    #[serde(rename = "Subnet")]
    subnet: Option<String>,
}

impl DockerNetwork {
    fn owned_by(&self, project: &str, name: &str) -> bool {
        self.labels.as_ref().is_some_and(|labels| {
            labels
                .get("com.docker.compose.project")
                .is_some_and(|label| label == project)
                && labels
                    .get("com.docker.compose.network")
                    .is_some_and(|label| label == name)
        })
    }

    fn bridge(&self) -> Option<String> {
        if self.driver != "bridge" {
            return None;
        }
        self.options
            .as_ref()
            .and_then(|options| options.get("com.docker.network.bridge.name"))
            .cloned()
            .or_else(|| self.id.get(..12).map(|prefix| format!("br-{prefix}")))
    }

    fn subnets(&self) -> impl Iterator<Item = Cidr> + '_ {
        self.ipam
            .config
            .iter()
            .flatten()
            .filter_map(|pool| Cidr::parse(pool.subnet.as_deref()?))
    }
}

fn conflicts(
    candidate: Cidr,
    owned: Option<(&str, &str)>,
    routes: &[Route],
    networks: &[DockerNetwork],
) -> Option<String> {
    let mut own_bridges = Vec::new();
    for network in networks {
        for subnet in network
            .subnets()
            .filter(|subnet| subnet.overlaps(candidate))
        {
            if subnet != candidate
                || !owned.is_some_and(|(project, name)| network.owned_by(project, name))
            {
                return Some(format!("Docker network {}", network.name));
            }
            if let Some(bridge) = network.bridge() {
                own_bridges.push(bridge);
            }
        }
    }
    for route in routes {
        let Some(destination) = route.dst.as_deref().and_then(Cidr::parse) else {
            continue;
        };
        if destination
            != (Cidr {
                first: 0,
                last: u32::MAX,
            })
            && candidate.overlaps(destination)
            && !(candidate.contains(destination)
                && route
                    .dev
                    .as_ref()
                    .is_some_and(|dev| own_bridges.contains(dev)))
        {
            return Some(format!(
                "host route {}",
                route.dst.as_deref().unwrap_or_default()
            ));
        }
    }
    None
}

fn select(
    routes: &[Route],
    networks: &[DockerNetwork],
    offset: usize,
) -> Result<NetworkPlan, String> {
    let mut available = (0..65_536 + 4096 + 256)
        .map(|index| (index + offset) % (65_536 + 4096 + 256))
        .map(|index| match index {
            0..65_536 => [10, (index / 256) as u8, index as u8],
            65_536..69_632 => [172, 16 + ((index - 65_536) / 256) as u8, index as u8],
            _ => [192, 168, index as u8],
        })
        .filter(|&candidate| conflicts(Cidr::subnet(candidate), None, routes, networks).is_none());
    let error = "No five unused private IPv4 /24 subnets are available for Runbook.";
    Ok(NetworkPlan {
        runner: available.next().ok_or(error)?,
        ingress: available.next().ok_or(error)?,
        core_db: Some(available.next().ok_or(error)?),
        edge: Some(available.next().ok_or(error)?),
        runner_egress: Some(available.next().ok_or(error)?),
    })
}

pub(super) fn preflight(
    install: Option<&Install>,
    ensure_stopped: impl FnOnce(&Install) -> Result<(), String>,
) -> Result<NetworkPlan, String> {
    let routes = output(
        Command::new("ip").args(["-j", "-4", "route", "show", "table", "all"]),
        "Install iproute2 and ensure the host IPv4 routes can be read.",
    )?;
    let routes: Vec<Route> = serde_json::from_slice(&routes.stdout)
        .map_err(|_| "Could not read the host IPv4 routes.")?;
    let listed = output(
        docker().args(["network", "ls", "-q"]),
        "Could not list Docker networks.",
    )?;
    let ids = String::from_utf8_lossy(&listed.stdout);
    let networks: Vec<DockerNetwork> = if ids.trim().is_empty() {
        Vec::new()
    } else {
        let result = output(
            docker()
                .args(["network", "inspect"])
                .args(ids.split_whitespace()),
            "Could not inspect Docker networks. Retry if another process changed the networks.",
        )?;
        serde_json::from_slice(&result.stdout)
            .map_err(|_| "Could not read Docker network subnets.")?
    };
    if let Some(install) = install {
        if let Some(plan) = install.networks {
            if let Some(reason) = plan_conflict(plan, &install.project, &routes, &networks) {
                ensure_stopped(install).map_err(|error| format!("{reason} {error}"))?;
            } else {
                return Ok(plan);
            }
        } else {
            ensure_stopped(install)?;
        }
    }
    let mut seed = [0; 4];
    getrandom::fill(&mut seed).map_err(|_| "Cannot choose private network subnets.")?;
    select(
        &routes,
        &networks,
        u32::from_ne_bytes(seed) as usize % (65_536 + 4096 + 256),
    )
}

fn plan_conflict(
    plan: NetworkPlan,
    project: &str,
    routes: &[Route],
    networks: &[DockerNetwork],
) -> Option<String> {
    for (name, octets) in plan.subnets() {
        let Some(octets) = octets else {
            return Some("The recorded installation needs a complete subnet plan.".into());
        };
        if let Some(other) = conflicts(
            Cidr::subnet(octets),
            Some((project, name)),
            routes,
            networks,
        ) {
            return Some(format!(
                "The recorded {name} subnet {}/24 overlaps {other}.",
                address(octets, 0)
            ));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selects_five_distinct_subnets_outside_host_routes_and_docker_networks() {
        let routes = [
            Route {
                dst: Some("default".into()),
                dev: Some("eth0".into()),
            },
            Route {
                dst: Some("172.31.0.0/16".into()),
                dev: Some("eth0".into()),
            },
        ];
        let network: DockerNetwork = serde_json::from_value(json!({
            "Id": "0123456789abcdef", "Name": "other", "Driver": "bridge",
            "IPAM": {"Config": [{"Subnet": "192.168.0.0/23"}]},
        }))
        .unwrap();
        let plan = select(&routes, &[network], 69_376).unwrap();
        assert_eq!(plan.runner, [192, 168, 2]);
        assert_eq!(plan.ingress, [192, 168, 3]);
        assert_eq!(plan.core_db, Some([192, 168, 4]));
        assert_eq!(plan.edge, Some([192, 168, 5]));
        assert_eq!(plan.runner_egress, Some([192, 168, 6]));
        assert!(plan.valid());
    }

    #[test]
    fn detects_vpn_overlaps_and_legacy_partial_plans() {
        let plan = select(&[], &[], 0).unwrap();
        let legacy = NetworkPlan {
            core_db: None,
            ..plan
        };
        assert!(
            plan_conflict(legacy, "runbook-fixture", &[], &[])
                .unwrap()
                .contains("complete subnet plan")
        );
        assert!(plan_conflict(plan, "runbook-fixture", &[], &[]).is_none());
        let routes = [Route {
            dst: Some("10.0.0.0/16".into()),
            dev: Some("tun0".into()),
        }];
        assert!(
            plan_conflict(plan, "runbook-fixture", &routes, &[])
                .unwrap()
                .contains("host route")
        );
        let replacement = select(&routes, &[], 0).unwrap();
        assert_ne!(replacement, plan);
        assert!(plan_conflict(replacement, "runbook-fixture", &routes, &[]).is_none());
    }

    #[test]
    fn accepts_own_bridge_routes_but_reports_overlapping_host_routes() {
        let network: DockerNetwork = serde_json::from_value(json!({
            "Id": "0123456789abcdef", "Name": "runbook-fixture_runner-internal", "Driver": "bridge",
            "Labels": {"com.docker.compose.project": "runbook-fixture", "com.docker.compose.network": "runner-internal"},
            "IPAM": {"Config": [{"Subnet": "172.31.89.0/24"}, {"Subnet": "fd00::/64"}]},
        })).unwrap();
        let subnet = Cidr::subnet([172, 31, 89]);
        let owned = Some(("runbook-fixture", "runner-internal"));
        let mut routes = vec![Route {
            dst: Some("172.31.89.0/24".into()),
            dev: Some("br-0123456789ab".into()),
        }];
        let networks = [network];
        assert!(conflicts(subnet, owned, &routes, &networks).is_none());
        assert!(
            conflicts(subnet, None, &routes, &networks)
                .unwrap()
                .contains("Docker network")
        );
        routes.push(Route {
            dst: Some("172.31.0.0/16".into()),
            dev: Some("eth0".into()),
        });
        assert_eq!(
            conflicts(subnet, owned, &routes, &networks).as_deref(),
            Some("host route 172.31.0.0/16")
        );
    }
}
