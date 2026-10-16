#!/usr/bin/env bash
# aksmonitor calls Azure and the cluster as the signed-in user, so access is granted to the users
# (normally the viewer/operator Entra group), not to the web app. Azure-side access for ONE cluster:
#   ./grant-access.sh <group-object-id> <aks-name> <aks-resource-group>
# Kubernetes-side permissions are separate: apply infra/k8s-rbac-read.yaml (and, only if you turn
# actions on, infra/k8s-rbac-actions.yaml) to the cluster.
set -euo pipefail
[ $# -eq 3 ] || { sed -n '2,6p' "$0"; exit 1; }
PRINCIPAL=$1; AKS=$2; AKS_RG=$3

AKS_ID=$(az resource show -n "$AKS" -g "$AKS_RG" --resource-type Microsoft.ContainerService/managedClusters --query id -o tsv)
RG_ID=$(az group show -n "$AKS_RG" --query id -o tsv)

assign() { az role assignment create --assignee-object-id "$PRINCIPAL" --assignee-principal-type Group --role "$1" --scope "$2" --only-show-errors -o none && echo "granted: $1 on ${2##*/}"; }

# Lets users find the cluster (list clusters in the resource group).
assign "Reader" "$RG_ID"
# Lets users read the cluster's API server address and CA certificate.
assign "Azure Kubernetes Service Cluster User Role" "$AKS_ID"

echo
echo "Next: kubectl apply -f infra/k8s-rbac-read.yaml  (after replacing GROUP_OBJECT_ID with $PRINCIPAL)"
