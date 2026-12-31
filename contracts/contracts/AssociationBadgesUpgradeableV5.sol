// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AssociationBadgesUpgradeableV4} from "./AssociationBadgesUpgradeableV4.sol";

/// @title AssociationBadgesUpgradeableV5
/// @notice Lets the owner create several events with one signature.
/// @dev Adds no storage and preserves every event, balance, claim nonce, and permission.
/// @custom:oz-upgrades-unsafe-allow missing-initializer
contract AssociationBadgesUpgradeableV5 is AssociationBadgesUpgradeableV4 {
    error BatchLengthMismatch();

    /// @notice Same checks and logs as `createEvent`, once per entry. Any invalid entry
    ///         reverts the whole batch.
    function createEvents(
        uint256[] calldata tokenIds,
        uint128[] calldata maxSupplies,
        string[] calldata metadataUris
    ) external onlyOwner {
        if (tokenIds.length != maxSupplies.length || tokenIds.length != metadataUris.length) {
            revert BatchLengthMismatch();
        }
        for (uint256 i = 0; i < tokenIds.length; i++) {
            if (_events[tokenIds[i]].maxSupply != 0) revert EventAlreadyExists(tokenIds[i]);
            if (maxSupplies[i] == 0) revert InvalidMaxSupply();
            if (bytes(metadataUris[i]).length == 0) revert InvalidMetadataURI();

            _events[tokenIds[i]] = EventConfig({
                maxSupply: maxSupplies[i],
                active: true,
                metadataUri: metadataUris[i]
            });
            emit EventConfigured(tokenIds[i], maxSupplies[i], metadataUris[i]);
            emit URI(metadataUris[i], tokenIds[i]);
        }
    }

    function implementationVersion() external pure virtual override returns (uint64) {
        return 5;
    }
}
